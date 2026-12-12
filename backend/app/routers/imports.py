from __future__ import annotations

import datetime as dt  # noqa: TC003 - FastAPI resolves the annotations at runtime.

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession  # noqa: TC002 - FastAPI resolves annotations.

from app.database import get_session
from app.models import ImportBatch
from app.schemas import ImportBatchOut, ImportDiffSummary, ImportResult, SnapshotDiffResponse
from app.services.barclays_manual import MAX_FILE, ReviewConflict, review_pair
from app.services.barclays_order_parser import DRIP_THRESHOLD_GBP
from app.services.barclays_sync_service import BarclaysPairError
from app.services.import_service import (
    DuplicateImportError,
    compare_import_batches,
    get_import_batch,
    get_import_diff_summary,
    import_hl_holdings_csv,
)

router = APIRouter(prefix="/api/imports", tags=["imports"])


@router.post("")
async def retired_snapshot():
    raise HTTPException(410, "Use the Barclays two-file review instead.")


async def _barclays(
    session: AsyncSession,
    holdings: UploadFile,
    orders: UploadFile,
    as_of_date: dt.date,
    *,
    drip_threshold: float,
    review_id: str | None = None,
    confirm_mapping: bool = False,
) -> dict:
    if not all((file.filename or "").lower().endswith(".xls") for file in (holdings, orders)):
        raise HTTPException(400, "Choose both original Barclays .xls exports.")
    try:
        return await review_pair(
            session,
            await holdings.read(MAX_FILE + 1),
            await orders.read(MAX_FILE + 1),
            as_of=as_of_date,
            drip_threshold_gbp=drip_threshold,
            review_id=review_id,
            confirm_mapping=confirm_mapping,
        )
    except ReviewConflict as exc:
        raise HTTPException(409, str(exc)) from None
    except BarclaysPairError as exc:
        raise HTTPException(400, str(exc)) from None
    except Exception:
        raise HTTPException(400, "Import failed. Check both exports and preview again.") from None


@router.post("/barclays/preview")
async def preview_barclays(
    holdings: UploadFile = File(...),
    orders: UploadFile = File(...),
    as_of_date: dt.date = Form(...),
    drip_threshold: float = Form(DRIP_THRESHOLD_GBP, ge=0, allow_inf_nan=False),
    session: AsyncSession = Depends(get_session),
) -> dict:
    return await _barclays(session, holdings, orders, as_of_date, drip_threshold=drip_threshold)


@router.post("/barclays/apply")
async def apply_barclays(
    holdings: UploadFile = File(...),
    orders: UploadFile = File(...),
    as_of_date: dt.date = Form(...),
    review_id: str = Form(...),
    confirm_mapping: bool = Form(False),
    drip_threshold: float = Form(DRIP_THRESHOLD_GBP, ge=0, allow_inf_nan=False),
    session: AsyncSession = Depends(get_session),
) -> dict:
    return await _barclays(
        session,
        holdings,
        orders,
        as_of_date,
        drip_threshold=drip_threshold,
        review_id=review_id,
        confirm_mapping=confirm_mapping,
    )


@router.post("/hl", response_model=ImportResult, status_code=status.HTTP_201_CREATED)
async def create_hl_import(
    file: UploadFile = File(...),
    as_of_date: dt.date | None = Form(default=None),
    file_metadata_date: dt.date | None = Form(default=None),
    force: bool = Form(default=False),
    session: AsyncSession = Depends(get_session),
) -> ImportResult:
    if not file.filename or not file.filename.lower().endswith(".csv"):
        raise HTTPException(status_code=400, detail="Please upload a .csv file.")
    payload = await file.read()
    if not payload:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    try:
        batch, summary = await import_hl_holdings_csv(
            session,
            file_bytes=payload,
            filename=file.filename,
            as_of_date=as_of_date,
            file_metadata_as_of=file_metadata_date,
            force=force,
        )
    except DuplicateImportError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "This exact file was already imported.",
                "existing_batch_id": exc.batch_id,
            },
        ) from exc
    except Exception:  # pragma: no cover - safety for malformed broker files
        await session.rollback()
        raise HTTPException(
            status_code=400,
            detail="Import failed. Check the broker file format and try again.",
        ) from None

    return ImportResult(
        batch=ImportBatchOut.model_validate(batch),
        summary=summary,
    )


@router.get("", response_model=list[ImportBatchOut])
async def list_imports(session: AsyncSession = Depends(get_session)) -> list[ImportBatchOut]:
    result = await session.execute(select(ImportBatch).order_by(ImportBatch.id.desc()))
    return [ImportBatchOut.model_validate(row) for row in result.scalars().all()]


@router.get("/diff", response_model=SnapshotDiffResponse)
async def compare_imports(
    from_id: int = Query(alias="from"),
    to_id: int = Query(alias="to"),
    account_name: str | None = Query(default=None),
    session: AsyncSession = Depends(get_session),
) -> SnapshotDiffResponse:
    data = await compare_import_batches(
        session,
        from_batch_id=from_id,
        to_batch_id=to_id,
        account_name=account_name,
    )
    if data is None:
        raise HTTPException(status_code=404, detail="Import batch not found.")
    return SnapshotDiffResponse.model_validate(data)


@router.get("/{batch_id}", response_model=ImportBatchOut)
async def get_import(
    batch_id: int,
    session: AsyncSession = Depends(get_session),
) -> ImportBatchOut:
    batch = await get_import_batch(session, batch_id)
    if batch is None:
        raise HTTPException(status_code=404, detail="Import batch not found.")
    return ImportBatchOut.model_validate(batch)


@router.get("/{batch_id}/diff", response_model=ImportDiffSummary)
async def get_import_diff(
    batch_id: int,
    session: AsyncSession = Depends(get_session),
) -> ImportDiffSummary:
    summary = await get_import_diff_summary(session, batch_id)
    if summary is None:
        raise HTTPException(status_code=404, detail="Import batch not found.")
    return ImportDiffSummary.model_validate(summary)
