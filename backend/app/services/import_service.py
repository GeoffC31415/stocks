from __future__ import annotations

import datetime as dt
import hashlib
from dataclasses import replace
from typing import TYPE_CHECKING, Any, TypedDict

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.models import AccountAlias, HoldingSnapshot, ImportBatch, Instrument
from app.services.barclays_parser import ParsedHoldingRow, parse_barclays_xls_bytes
from app.services.hl_parser import parse_hl_holdings_csv_bytes
from app.services.portfolio_service import get_latest_batch_for_account
from app.services.valuation_service import valuation_state_at_batch

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


async def resolve_account_name(
    session: AsyncSession,
    source_account_name: str,
) -> str:
    """Map a source account name to its canonical name via AccountAlias."""
    stmt = select(AccountAlias).where(
        AccountAlias.source_account_name == source_account_name,
    )
    alias = (await session.execute(stmt)).scalar_one_or_none()
    if alias is not None:
        return alias.canonical_account_name
    return source_account_name


async def get_latest_observation_for_account(
    session: AsyncSession, account_name: str,
) -> ImportBatch | None:
    """Latest ingested observation, distinct from latest-dated valuation."""
    return await session.scalar(
        select(ImportBatch)
        .join(HoldingSnapshot, HoldingSnapshot.import_batch_id == ImportBatch.id)
        .join(Instrument, Instrument.id == HoldingSnapshot.instrument_id)
        .where(Instrument.account_name == account_name)
        .order_by(ImportBatch.id.desc()).limit(1)
    )


class DuplicateImportError(Exception):
    def __init__(self, batch_id: int) -> None:
        self.batch_id = batch_id
        super().__init__(f"Identical file already imported as batch {batch_id}")


class SnapshotProjection(TypedDict):
    scheme: str
    sha256: str


def _matches_observation(
    batch: ImportBatch, raw_sha256: str, filename: str | None, projection: SnapshotProjection | None,
) -> bool:
    if batch.file_sha256 == raw_sha256:
        return True
    if projection is None or batch.filename != filename:
        return False
    # A legacy raw digest can also prove equality if the projected source bytes
    # reproduce it exactly. Never infer a digest from mapped snapshots.
    return batch.file_sha256 == projection["sha256"] or (
        (batch.diff_summary or {}).get("source_projection") == projection
    )


async def _snapshots_for_batch(session: AsyncSession, batch_id: int) -> list[HoldingSnapshot]:
    q = await session.execute(
        select(HoldingSnapshot)
        .where(HoldingSnapshot.import_batch_id == batch_id)
        .options(selectinload(HoldingSnapshot.instrument))
    )
    return list(q.scalars().all())


async def _portfolio_snapshots_after_batch(
    session: AsyncSession,
    batch_id: int,
    account_name: str | None = None,
) -> list[HoldingSnapshot]:
    """Use the same canonical boundaries as contribution analysis."""
    batch = await session.get(ImportBatch, batch_id)
    if batch is None:
        return []
    state = await valuation_state_at_batch(session, batch, account_name)
    return state.snapshots if state is not None else []


async def get_import_batch(session: AsyncSession, batch_id: int) -> ImportBatch | None:
    return await session.get(ImportBatch, batch_id)


async def get_import_diff_summary(session: AsyncSession, batch_id: int) -> dict[str, Any] | None:
    batch = await get_import_batch(session, batch_id)
    if batch is None:
        return None

    summary = batch.diff_summary or {}
    previous_batch_id = summary.get("previous_batch_id")
    previous_as_of_date = summary.get("previous_as_of_date")
    if previous_batch_id is not None and previous_as_of_date is None:
        prev_batch = await get_import_batch(session, int(previous_batch_id))
        previous_as_of_date = prev_batch.as_of_date if prev_batch is not None else None

    return {
        "batch_id": batch.id,
        "as_of_date": batch.as_of_date,
        "previous_batch_id": previous_batch_id,
        "previous_as_of_date": previous_as_of_date,
        "new_instrument_ids": summary.get("new_instrument_ids", []),
        "closed": summary.get("closed", []),
        "changed": summary.get("changed", []),
        "row_count": summary.get("row_count"),
        "orders_linked": summary.get("orders_linked"),
    }


def _delta(after: float | None, before: float | None) -> float | None:
    if after is None or before is None:
        return None
    return after - before


async def compare_import_batches(
    session: AsyncSession,
    *,
    from_batch_id: int,
    to_batch_id: int,
    account_name: str | None = None,
) -> dict[str, Any] | None:
    from_batch = await get_import_batch(session, from_batch_id)
    to_batch = await get_import_batch(session, to_batch_id)
    if from_batch is None or to_batch is None:
        return None

    from_snapshots = await _portfolio_snapshots_after_batch(session, from_batch_id, account_name)
    to_snapshots = await _portfolio_snapshots_after_batch(session, to_batch_id, account_name)
    from_by_instrument = {s.instrument_id: s for s in from_snapshots}
    to_by_instrument = {s.instrument_id: s for s in to_snapshots}
    total_from = sum(s.value_gbp or 0.0 for s in from_snapshots)
    total_to = sum(s.value_gbp or 0.0 for s in to_snapshots)

    rows: list[dict[str, Any]] = []
    for instrument_id in sorted(set(from_by_instrument) | set(to_by_instrument)):
        from_snap = from_by_instrument.get(instrument_id)
        to_snap = to_by_instrument.get(instrument_id)
        snap = to_snap or from_snap
        if snap is None:
            continue

        inst = snap.instrument
        value_from = from_snap.value_gbp if from_snap is not None else None
        value_to = to_snap.value_gbp if to_snap is not None else None
        weight_from = ((value_from or 0.0) / total_from * 100.0) if total_from > 0 else None
        weight_to = ((value_to or 0.0) / total_to * 100.0) if total_to > 0 else None
        rows.append(
            {
                "instrument_id": instrument_id,
                "identifier": inst.identifier,
                "security_name": inst.security_name,
                "account_name": inst.account_name,
                "quantity_from": from_snap.quantity if from_snap is not None else None,
                "quantity_to": to_snap.quantity if to_snap is not None else None,
                "delta_quantity": _delta(
                    to_snap.quantity if to_snap is not None else None,
                    from_snap.quantity if from_snap is not None else None,
                ),
                "value_from_gbp": value_from,
                "value_to_gbp": value_to,
                "delta_value_gbp": _delta(value_to, value_from),
                "price_from": from_snap.last_price if from_snap is not None else None,
                "price_to": to_snap.last_price if to_snap is not None else None,
                "delta_price": _delta(
                    to_snap.last_price if to_snap is not None else None,
                    from_snap.last_price if from_snap is not None else None,
                ),
                "weight_from_pct": weight_from,
                "weight_to_pct": weight_to,
                "delta_weight_pct": _delta(weight_to, weight_from),
                "status": (
                    "new"
                    if from_snap is None
                    else "closed"
                    if to_snap is None
                    else "changed"
                    if _delta(value_to, value_from) or _delta(to_snap.quantity, from_snap.quantity)
                    else "unchanged"
                ),
            }
        )

    rows.sort(key=lambda row: abs(row["delta_value_gbp"] or 0.0), reverse=True)
    return {"from_batch": from_batch, "to_batch": to_batch, "rows": rows}


async def get_or_create_instrument(
    session: AsyncSession,
    row: ParsedHoldingRow,
) -> Instrument:
    stmt = select(Instrument).where(
        Instrument.account_name == row.account_name,
        Instrument.identifier == row.identifier,
    )
    inst = (await session.execute(stmt)).scalar_one_or_none()
    if inst:
        inst.security_name = row.investment
        inst.is_cash = row.is_cash
        return inst
    # Use INSERT OR REPLACE to handle the rare case where a duplicate
    # already exists (e.g. from an earlier bug that bypassed the constraint).
    from sqlalchemy.dialects.sqlite import insert

    insert_stmt = insert(Instrument).values(
        account_name=row.account_name,
        identifier=row.identifier,
        security_name=row.investment,
        is_cash=row.is_cash,
        closed_at=None,
    )
    insert_stmt = insert_stmt.on_conflict_do_update(
        index_elements=["account_name", "identifier"],
        set_={
            "security_name": insert_stmt.excluded.security_name,
            "is_cash": insert_stmt.excluded.is_cash,
        },
    )
    await session.execute(insert_stmt)
    await session.flush()
    inst = (await session.execute(stmt)).scalar_one()
    return inst


def _qty_changed(a: float | None, b: float | None) -> bool:
    if a is None and b is None:
        return False
    if a is None or b is None:
        return True
    return abs(a - b) > 1e-6


async def import_barclays_xls(
    session: AsyncSession,
    *,
    file_bytes: bytes,
    filename: str | None,
    as_of_date: dt.date | None,
    file_metadata_as_of: dt.date | None = None,
    force: bool = False,
) -> tuple[ImportBatch, dict[str, Any]]:
    sha = hashlib.sha256(file_bytes).hexdigest()
    parsed_rows, inferred_as_of = parse_barclays_xls_bytes(
        file_bytes,
        default_as_of_date=as_of_date,
    )
    effective_date = as_of_date or file_metadata_as_of or inferred_as_of
    return await import_holding_snapshot(
        session,
        parsed_rows=parsed_rows,
        as_of_date=effective_date,
        filename=filename,
        file_sha256=sha,
        force=force,
    )


async def import_hl_holdings_csv(
    session: AsyncSession,
    *,
    file_bytes: bytes,
    filename: str | None,
    as_of_date: dt.date | None,
    file_metadata_as_of: dt.date | None = None,
    force: bool = False,
) -> tuple[ImportBatch, dict[str, Any]]:
    sha = hashlib.sha256(file_bytes).hexdigest()
    parsed_rows, inferred_as_of = parse_hl_holdings_csv_bytes(file_bytes)
    effective_date = as_of_date or inferred_as_of or file_metadata_as_of or dt.date.today()
    return await import_holding_snapshot(
        session,
        parsed_rows=parsed_rows,
        as_of_date=effective_date,
        filename=filename,
        file_sha256=sha,
        force=force,
    )


async def import_holding_snapshot(
    session: AsyncSession,
    *,
    parsed_rows: list[ParsedHoldingRow],
    as_of_date: dt.date,
    filename: str | None,
    file_sha256: str,
    force: bool = False,
    preserve_missing_identifiers: set[str] | None = None,
    commit: bool = True,
    latest_observation: bool = False,
    latest_projection: SnapshotProjection | None = None,
    rematch_history: bool = True,
) -> tuple[ImportBatch, dict[str, Any]]:
    if latest_observation and not force:
        accounts = {await resolve_account_name(session, row.account_name) for row in parsed_rows}
        latest = [await get_latest_observation_for_account(session, name) for name in accounts]
        if latest and all(
            batch is not None and _matches_observation(batch, file_sha256, filename, latest_projection)
            for batch in latest
        ):
            raise DuplicateImportError(max(batch.id for batch in latest if batch is not None))
    elif not force:
        dup = (
            await session.execute(
                select(ImportBatch).where(ImportBatch.file_sha256 == file_sha256)
                .order_by(ImportBatch.id.desc()).limit(1)
            )
        ).scalar_one_or_none()
        if dup is not None:
            raise DuplicateImportError(dup.id)

    # Resolve account names through aliases so imports always land on the
    # canonical account and never create duplicate accounts.
    parsed_rows = [
        replace(row, account_name=await resolve_account_name(session, row.account_name))
        for row in parsed_rows
    ]

    batch_accounts = {row.account_name for row in parsed_rows}
    previous_batches: dict[int, ImportBatch] = {}
    prev_by_instrument: dict[int, HoldingSnapshot] = {}
    for account_name in batch_accounts:
        prev_batch = await get_latest_batch_for_account(session, account_name)
        if prev_batch is None:
            continue
        previous_batches[prev_batch.id] = prev_batch
        for snapshot in await _snapshots_for_batch(session, prev_batch.id):
            if snapshot.instrument.account_name == account_name:
                prev_by_instrument[snapshot.instrument_id] = snapshot

    prev_batch = (
        max(previous_batches.values(), key=lambda batch: batch.id) if previous_batches else None
    )

    batch = ImportBatch(
        as_of_date=as_of_date,
        file_sha256=file_sha256,
        filename=filename,
        diff_summary=None,
    )
    session.add(batch)
    await session.flush()

    paired: list[tuple[HoldingSnapshot, Instrument]] = []
    for row in parsed_rows:
        inst = await get_or_create_instrument(session, row)
        snap = HoldingSnapshot(
            import_batch_id=batch.id,
            instrument_id=inst.id,
            investment_label=row.investment,
            quantity=row.quantity,
            last_price=row.last_price,
            last_price_ccy=row.last_price_ccy,
            value=row.value,
            value_ccy=row.value_ccy,
            fx_rate=row.fx_rate,
            last_price_pence=row.last_price_pence,
            value_gbp=row.value_gbp,
            book_cost=row.book_cost,
            book_cost_ccy=row.book_cost_ccy,
            average_fx_rate=row.average_fx_rate,
            book_cost_gbp=row.book_cost_gbp,
            pct_change=row.pct_change,
        )
        session.add(snap)
        paired.append((snap, inst))

    await session.flush()

    curr_ids = {inst.id for _, inst in paired}
    new_ids: list[int] = []
    closed: list[dict[str, Any]] = []
    changed: list[dict[str, Any]] = []

    for iid, prev_s in prev_by_instrument.items():
        if iid not in curr_ids:
            inst = prev_s.instrument
            if inst.identifier in (preserve_missing_identifiers or set()):
                inst.closed_at = None
                continue
            closed.append(
                {
                    "instrument_id": iid,
                    "identifier": inst.identifier,
                    "account_name": inst.account_name,
                    "security_name": inst.security_name,
                }
            )
            inst.closed_at = dt.datetime.now(dt.UTC)

    for snap, inst in paired:
        iid = inst.id
        if iid not in prev_by_instrument:
            new_ids.append(iid)
            inst.closed_at = None
            continue
        prev_s = prev_by_instrument[iid]
        inst.closed_at = None
        if _qty_changed(prev_s.quantity, snap.quantity) or (
            prev_s.value_gbp is not None
            and snap.value_gbp is not None
            and abs(prev_s.value_gbp - snap.value_gbp) > 0.01
        ):
            changed.append(
                {
                    "instrument_id": iid,
                    "identifier": inst.identifier,
                    "account_name": inst.account_name,
                    "security_name": inst.security_name,
                    "quantity_before": prev_s.quantity,
                    "quantity_after": snap.quantity,
                    "value_before": prev_s.value_gbp,
                    "value_after": snap.value_gbp,
                    "delta_value_gbp": _delta(snap.value_gbp, prev_s.value_gbp),
                }
            )

    from app.services.instrument_matcher import link_orders_to_instruments

    orders_linked = (
        await link_orders_to_instruments(session, commit=commit) if rematch_history else 0
    )

    summary: dict[str, Any] = {
        "previous_batch_id": prev_batch.id if prev_batch is not None else None,
        "previous_as_of_date": prev_batch.as_of_date.isoformat()
        if prev_batch is not None
        else None,
        "new_instrument_ids": new_ids,
        "closed": closed,
        "changed": changed,
        "row_count": len(parsed_rows),
        "orders_linked": orders_linked,
    }
    if latest_projection is not None and latest_projection["sha256"] != file_sha256:
        summary["source_projection"] = latest_projection
    batch.diff_summary = summary
    if commit:
        await session.commit()
        await session.refresh(batch)
    else:
        await session.flush()
    return batch, summary
