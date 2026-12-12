"""Owner-reviewed Barclays updates. No credential access or server-side file cache."""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import io
import json
import math
import re
import secrets
import zipfile
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

from sqlalchemy import func, select, text

from app.models import AccountAlias, HoldingSnapshot, Instrument, Order
from app.services.barclays_order_parser import DRIP_THRESHOLD_GBP
from app.services.barclays_sync_service import BarclaysPairError, stage_pair, validate_pair
from app.services.import_service import get_latest_observation_for_account, resolve_account_name
from app.services.order_fingerprint import order_fingerprint
from app.services.portfolio_service import get_latest_batch_for_account

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

# A restart invalidates outstanding reviews. A review is a binding, not authentication.
_KEY = secrets.token_bytes(32)
MAX_FILE = 4 * 1024 * 1024


class ReviewConflict(BarclaysPairError):
    pass


def _check_file(data: bytes) -> None:
    if not data or len(data) > MAX_FILE:
        raise BarclaysPairError("Choose two non-empty exports of at most 4 MiB each.")
    if data.startswith(bytes.fromhex("d0cf11e0a1b11ae1")):
        return
    # Excel may use a zipped workbook container despite the export name.
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as book:
            entries = book.infolist()
            if (
                len(entries) > 100
                or sum(e.file_size for e in entries) > 16 * 1024 * 1024
                or "xl/workbook.xml" not in book.namelist()
            ):
                raise BarclaysPairError("Unsupported workbook size or format.")
    except zipfile.BadZipFile:
        raise BarclaysPairError("Use original Barclays spreadsheet exports.") from None


async def review_pair(
    session: AsyncSession,
    holdings: bytes,
    orders: bytes,
    *,
    as_of: dt.date,
    drip_threshold_gbp: float = DRIP_THRESHOLD_GBP,
    review_id: str | None = None,
    confirm_mapping: bool = False,
) -> dict:
    """Run the same checked operation twice. Only an exact confirmed replay can commit."""
    if as_of > dt.datetime.now(ZoneInfo("Europe/London")).date():
        raise BarclaysPairError("The valuation date cannot be in the future.")
    for data in (holdings, orders):
        _check_file(data)
    pair = validate_pair(holdings, orders, as_of=as_of, drip_threshold_gbp=drip_threshold_gbp)
    account = pair.account_name
    keys = {
        order_fingerprint(
            security_name=o.security_name,
            order_date=o.order_date,
            order_status=o.order_status,
            account_name=o.account_name,
            side=o.side,
            quantity=o.quantity,
            cost_proceeds_gbp=o.cost_proceeds_gbp,
            country=o.country,
        )
        for o in pair.orders
    }
    if len(keys) != len(pair.orders):
        raise BarclaysPairError("Indistinguishable completed orders in one file need review.")
    labels = {o.account_name for o in pair.orders}
    if len(labels) > 1:
        raise BarclaysPairError("Mixed order account labels need review.")
    label = next(iter(labels), None)
    if session.in_transaction():
        raise RuntimeError("A fresh import session is required.")
    try:
        # SQLite SELECT does not normally take the writer reservation. Acquire it
        # before reading the baseline so a simultaneous worker cannot displace it.
        await session.execute(text("BEGIN IMMEDIATE"))
        latest = await get_latest_batch_for_account(session, account)
        ingested = await get_latest_observation_for_account(session, account)
        if (
            latest is None
            or ingested is None
            or latest.id != ingested.id
            or not (latest.filename or "").lower().endswith(".xls")
            or await resolve_account_name(session, account) != account
        ):
            raise BarclaysPairError(
                "No unambiguous existing Barclays XLS account matches this pair. Check the account before importing."
            )
        existing = (
            await session.execute(
                select(
                    Instrument.identifier,
                    HoldingSnapshot.value_gbp,
                    HoldingSnapshot.quantity,
                    Instrument.is_cash,
                    Instrument.security_name,
                )
                .join(HoldingSnapshot, HoldingSnapshot.instrument_id == Instrument.id)
                .where(
                    HoldingSnapshot.import_batch_id == latest.id, Instrument.account_name == account
                )
            )
        ).all()
        old = {r.identifier: r for r in existing}
        if len(old) != len(existing):
            raise BarclaysPairError("Duplicate positions in the prior snapshot need review.")
        mapping_required = False
        other_links = 0
        if label:
            aliases = (
                await session.scalars(
                    select(AccountAlias).where(AccountAlias.source_account_name == label)
                )
            ).all()
            if aliases:
                if (
                    len(aliases) != 1
                    or aliases[0].source != "barclays_orders"
                    or aliases[0].canonical_account_name != account
                ):
                    raise BarclaysPairError(
                        "The order account mapping conflicts with the snapshot. Check Matching before importing."
                    )
            else:
                if (
                    label != account
                    and await session.scalar(
                        select(Instrument.id).where(Instrument.account_name == label).limit(1)
                    )
                    is not None
                ):
                    raise BarclaysPairError(
                        "The order label identifies another account. Check Matching first."
                    )
                mapping_required = True
                # This proposed mapping is rolled back unless separately accepted.
                session.add(
                    AccountAlias(
                        source="barclays_orders",
                        source_account_name=label,
                        canonical_account_name=account,
                        created_by="owner",
                    )
                )
                await session.flush()
            other_links = (
                await session.scalar(
                    select(func.count())
                    .select_from(Order)
                    .join(Instrument)
                    .where(Order.account_name == label, Instrument.account_name != account)
                )
                or 0
            )

        before_id = await session.scalar(select(func.max(Order.id))) or 0
        result = await stage_pair(session, pair, orders, as_of=as_of, manual_holdings=holdings)
        added = (
            await session.execute(
                select(Order.order_fingerprint, Instrument.account_name, Instrument.identifier)
                .outerjoin(Instrument)
                .where(Order.id > before_id)
                .order_by(Order.order_fingerprint)
            )
        ).all()
        if any(row.account_name not in (None, account) for row in added):
            raise BarclaysPairError(
                "A new order would link to a different account. Review matching first."
            )
        changes = []
        for row in pair.holdings:
            prev = old.get(row.identifier)
            if not row.is_cash and (not row.quantity or row.identifier.upper() == "CASH"):
                raise BarclaysPairError(
                    "A zero quantity or reserved security identifier needs review."
                )
            if prev is not None and prev.is_cash != row.is_cash:
                raise BarclaysPairError("Cash and security identifiers conflict.")
            if prev is None or (prev.quantity, prev.value_gbp, prev.security_name) != (
                row.quantity,
                row.value_gbp,
                row.investment,
            ):
                changes.append(
                    {
                        "name": row.investment,
                        "identifier": row.identifier,
                        "new": prev is None,
                        "before_gbp": prev.value_gbp if prev else None,
                        "after_gbp": row.value_gbp,
                        "before_qty": prev.quantity if prev else None,
                        "after_qty": row.quantity,
                    }
                )
        if any(r.value_gbp is None or not math.isfinite(r.value_gbp) for r in pair.holdings):
            raise BarclaysPairError("An imported GBP value is missing or invalid.")
        report = dict(
            **result,
            account=account,
            order_label=label,
            mapping_required=mapping_required,
            other_links=other_links,
            valuation_date=as_of.isoformat(),
            previous_date=latest.as_of_date.isoformat(),
            changes=changes,
            positions=len(pair.holdings) - 1,
            completed=len(pair.orders),
            unmatched=sum(r.account_name is None for r in added),
            cash_gbp=next(r.value_gbp for r in pair.holdings if r.is_cash),
            total_gbp=round(
                math.fsum(r.value_gbp for r in pair.holdings if r.value_gbp is not None), 2
            ),
        )
        evidence = [
            report,
            drip_threshold_gbp,
            latest.id,
            latest.file_sha256,
            [tuple(row) for row in added],
            hashlib.sha256(holdings).hexdigest(),
            hashlib.sha256(orders).hexdigest(),
        ]
        token = hmac.digest(
            _KEY, json.dumps(evidence, sort_keys=True, allow_nan=False).encode(), "sha256"
        ).hex()
        if review_id is None:
            await session.rollback()
        else:
            if not re.fullmatch(r"[a-f0-9]{64}", review_id) or not hmac.compare_digest(
                review_id, token
            ):
                raise ReviewConflict(
                    "Files, date, DRIP threshold or saved data changed. Preview again."
                )
            if mapping_required and not confirm_mapping:
                raise ReviewConflict("Check and confirm the order account mapping first.")
            if mapping_required or result["snapshot"] == "imported" or added:
                await session.commit()
            else:
                await session.rollback()  # No empty history batches for a re-export.
        return dict(**report, review_id=token, applied=review_id is not None)
    except BaseException:
        await session.rollback()
        raise
