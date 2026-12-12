"""Website review/apply uses a real SQLite transaction and synthetic workbooks."""

import datetime as dt
import io

import httpx
import openpyxl
import pytest
from fastapi import FastAPI
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlite_schema import create_file_schema
from test_barclays_sync_service import ACCOUNT, DAY, change_cell, pair, row_counts

from app.database import get_session
from app.models import AccountAlias, Instrument, Order
from app.routers import imports, orders
from app.services import barclays_sync_service as service
from app.services.import_service import import_barclays_xls

URL = "/api/imports/barclays/"


@pytest.fixture
async def site(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'synthetic.db'}")
    await create_file_schema(engine)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    h, _ = pair()
    async with factory() as session:
        await import_barclays_xls(session, file_bytes=h, filename="old.xls", as_of_date=DAY)
    app = FastAPI()
    app.include_router(imports.router)
    app.include_router(orders.router)

    async def dependency():
        async with factory() as session:
            yield session

    app.dependency_overrides[get_session] = dependency
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            yield client, factory
    finally:
        await engine.dispose()


async def submit(client, token=None, *, confirm=False, date=None, files=None, drip_threshold=None):
    h, o = files or pair()
    fields = {"as_of_date": str(date or DAY + dt.timedelta(days=1))}
    if drip_threshold is not None:
        fields["drip_threshold"] = str(drip_threshold)
    if token is not None:
        fields.update(review_id=token, confirm_mapping=str(confirm))
    return await client.post(
        URL + ("preview" if token is None else "apply"),
        data=fields,
        files={"holdings": ("private-name.xls", h), "orders": ("history.xls", o)},
    )


async def retained(factory):
    async with factory() as db:
        assert await row_counts(db) == [1, 2, 0, 0]
        assert await db.scalar(select(func.count()).select_from(AccountAlias)) == 0
        assert not (
            await db.scalar(select(Instrument).where(Instrument.identifier == "EXM"))
        ).closed_at


async def test_manual_review_is_reversible_and_apply_is_atomic(site):
    client, factory = site
    files = pair()
    response = await submit(client, files=files)
    assert response.status_code == 200
    report = response.json()
    assert report["account"] == ACCOUNT and report["mapping_required"]
    assert report["cash_gbp"] == 3 and report["total_gbp"] == 13
    assert report["orders_imported"] == 1 and not report["applied"]
    token = report["review_id"]
    await retained(factory)
    assert (await submit(client, token, files=files)).status_code == 409
    await retained(factory)
    accepted = await submit(client, token, files=files, confirm=True)
    assert accepted.status_code == 200 and accepted.json()["applied"]
    assert (await submit(client, token, files=files, confirm=True)).status_code == 409
    repeat = (await submit(client, files=files)).json()
    assert not repeat["mapping_required"] and repeat["orders_imported"] == 0
    assert repeat["snapshot"] == "unchanged"
    async with factory() as db:
        assert await row_counts(db) == [2, 4, 1, 1]
        assert (await db.scalar(select(AccountAlias))).canonical_account_name == ACCOUNT


@pytest.mark.parametrize("threshold,expected", [(100, False), (0, False), (None, True)])
async def test_manual_drip_threshold_classifies_new_buy(site, threshold, expected):
    client, factory = site
    h, o = pair()
    files = (h, change_cell(o, 7, 500))
    preview = await submit(client, files=files, drip_threshold=threshold)
    assert preview.status_code == 200
    applied = await submit(
        client, preview.json()["review_id"], confirm=True, files=files, drip_threshold=threshold
    )
    assert applied.status_code == 200
    async with factory() as db:
        assert (await db.scalars(select(Order.is_drip))).one() is expected


async def test_changed_drip_threshold_invalidates_review_even_for_same_classification(site):
    client, factory = site
    h, o = pair()
    files = (h, change_cell(o, 7, 500))
    preview = await submit(client, files=files, drip_threshold=100)
    assert preview.status_code == 200
    applied = await submit(
        client, preview.json()["review_id"], confirm=True, files=files, drip_threshold=200
    )
    assert applied.status_code == 409
    await retained(factory)


@pytest.mark.parametrize("threshold", ["-1", "NaN", "inf", "not-a-number"])
async def test_invalid_drip_threshold_rejected_on_preview_and_apply(site, threshold):
    client, factory = site
    files = pair()
    token = (await submit(client, files=files)).json()["review_id"]
    for review in (None, token):
        response = await submit(client, review, confirm=True, files=files, drip_threshold=threshold)
        assert response.status_code == 422
    await retained(factory)


async def test_exact_same_day_legacy_snapshot_does_not_get_a_second_batch(site):
    client, factory = site
    h, o = pair()
    # Use an exact retained workbook; generated XLS files can have timestamp metadata.
    files = (change_cell(h, 10, 12), o)
    async with factory() as db:
        await import_barclays_xls(db, file_bytes=files[0], filename="legacy.xls", as_of_date=DAY)
    response = await submit(client, files=files, date=DAY)
    assert response.status_code == 200
    report = response.json()
    assert report["snapshot"] == "unchanged"
    assert report["orders_imported"] == 1
    applied = await submit(client, report["review_id"], files=files, date=DAY, confirm=True)
    assert applied.status_code == 200
    async with factory() as db:
        assert await row_counts(db) == [2, 4, 1, 1]
    tomorrow = await submit(client, files=files, date=DAY + dt.timedelta(days=1))
    assert tomorrow.json()["snapshot"] == "imported"


async def test_legacy_single_files_cannot_close_holdings_or_bypass_review(site):
    client, factory = site
    h, o = pair()
    for url, data in [("/api/imports", h), ("/api/orders/import", o)]:
        result = await client.post(url, files={"file": ("test.xls", data)}, data={"force": "true"})
        assert result.status_code == 410
    await retained(factory)


async def test_missing_rows_bad_dates_and_different_workbooks_never_commit(site):
    client, factory = site
    h, o = pair()
    book = openpyxl.load_workbook(io.BytesIO(h))
    book.active.delete_rows(4)
    out = io.BytesIO()
    book.save(out)
    assert (await submit(client, files=(out.getvalue(), o))).status_code == 400
    assert (await submit(client, files=(change_cell(h, 3, 0), o))).status_code == 400
    assert (await submit(client, files=(h, change_cell(o, 4, "Other")))).status_code == 400
    for date in (DAY - dt.timedelta(days=1), dt.date(2099, 1, 1)):
        assert (await submit(client, date=date)).status_code == 400
    report = (await submit(client, files=(h, o))).json()
    token = report["review_id"]
    for files in [(change_cell(h, 10, 77), o), (h, change_cell(o, 7, 12))]:
        assert (await submit(client, token, confirm=True, files=files)).status_code == 409
    assert (await submit(client, token, confirm=True, files=(h, o), date=DAY)).status_code == 409
    await retained(factory)


async def test_apply_rolls_back_after_late_order_failure_and_hides_details(site, monkeypatch):
    client, factory = site
    files = pair()
    token = (await submit(client, files=files)).json()["review_id"]
    ingest = service.ingest_parsed_orders

    async def fail(*args, **kwargs):
        await ingest(*args, **kwargs)
        raise RuntimeError("PRIVATE_SENTINEL")

    monkeypatch.setattr(service, "ingest_parsed_orders", fail)
    for review in (None, token):
        response = await submit(client, review, files=files, confirm=True)
        assert response.status_code == 400 and "PRIVATE_SENTINEL" not in response.text
        assert "private-name" not in response.text and "Import failed" in response.text
        await retained(factory)


async def test_review_pins_baseline_and_rejects_ambiguous_mapping(site):
    client, factory = site
    files = pair()
    token = (await submit(client, files=files)).json()["review_id"]
    async with factory() as db:
        await import_barclays_xls(
            db, file_bytes=change_cell(files[0], 10, 9), filename="new.xls", as_of_date=DAY
        )
    assert (await submit(client, token, confirm=True, files=files)).status_code == 409
    async with factory() as db:
        db.add(
            AccountAlias(
                source="barclays_orders",
                source_account_name="Investment ISA",
                canonical_account_name="Other",
            )
        )
        await db.commit()
    assert (await submit(client, files=files)).status_code == 400
    async with factory() as db:
        assert await row_counts(db) == [2, 4, 0, 0]


async def test_duplicate_completed_order_in_one_workbook_is_not_silently_lost(site):
    client, factory = site
    h, o = pair()
    book = openpyxl.load_workbook(io.BytesIO(o))
    book.active.append([cell.value for cell in book.active[4]])
    stream = io.BytesIO()
    book.save(stream)
    assert (await submit(client, files=(h, stream.getvalue()))).status_code == 400
    await retained(factory)
