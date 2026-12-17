"""Inventory and historical usage statistics endpoints."""

import json
import math
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, BeforeValidator, Field
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.api.v1.models import (
    MultiColorDirection,
    OnOrderInfo,
    SpoolmanDateTime,
    _normalize_stored_color_hex,
    _normalize_stored_multi_color_hexes,
)
from spoolman.database import filament, models, stats
from spoolman.database.database import get_db_session
from spoolman.database.stats import UsageBucket
from spoolman.database.utils import utc_timezone_naive
from spoolman.settings import SETTINGS

router = APIRouter(
    prefix="/stats",
    tags=["stats"],
)

# ruff: noqa: D103


class UsageStat(BaseModel):
    period: str = Field(
        description="The time bucket, labelled by its start: a date (YYYY-MM-DD) for day/week, a "
        "month (YYYY-MM), or a year (YYYY).",
        examples=["2026-07"],
    )
    consumed_weight: float = Field(
        description="Net filament consumed in this period, in grams (sum of used_weight deltas).",
        examples=[1234.5],
    )
    cost: float = Field(
        description="Estimated cost of the consumed filament in the system currency, priced at each "
        "spool's price per gram. 0 where the price or net weight is unknown.",
        examples=[24.69],
    )


class HomeSpool(BaseModel):
    id: int
    filament_id: int
    initial_weight: float | None = Field(description="Initial net weight, falling back to the filament weight.")
    remaining_weight: float | None
    location: str | None
    price: float | None = Field(description="The spool's price override, if set.")
    registered: SpoolmanDateTime
    last_used: SpoolmanDateTime | None


class HomeFilamentVendor(BaseModel):
    id: int
    name: str


class HomeFilament(BaseModel):
    id: int
    name: str | None = None
    material: str | None = None
    price: float | None = None
    color_hex: Annotated[str | None, BeforeValidator(_normalize_stored_color_hex)] = None
    multi_color_hexes: Annotated[str | None, BeforeValidator(_normalize_stored_multi_color_hexes)] = None
    multi_color_direction: MultiColorDirection | None = None
    low_stock_threshold: float | None = None
    remaining_weight: float = Field(description="Total remaining weight of active spools, in grams.")
    on_order: OnOrderInfo | None = None
    vendor: HomeFilamentVendor | None = None


class LowStockCount(BaseModel):
    count: int


def _parse_fallback_g(raw: str) -> float:
    """Treat unreadable or non-finite settings as a disabled fallback."""
    try:
        grams = float(json.loads(raw))
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return grams if math.isfinite(grams) else 0.0


@router.get(
    "/low-stock-count",
    name="Count filaments needing restocking",
    description="Count filaments at or below their positive stock threshold without outstanding orders.",
)
async def low_stock_count(db: Annotated[AsyncSession, Depends(get_db_session)]) -> LowStockCount:
    definition = SETTINGS["low_stock_fallback_g"]
    saved = await db.get(models.Setting, definition.key)
    fallback_g = _parse_fallback_g(saved.value if saved is not None else definition.default)
    return LowStockCount(count=await filament.count_low_stock(db, fallback_g))


@router.get(
    "/home-spools",
    name="Active spool data for the Home dashboard",
    description="Return active spools in ID order with the fields used by the dashboard and its links.",
    response_model=list[HomeSpool],
)
async def home_spools(db: Annotated[AsyncSession, Depends(get_db_session)]) -> list[dict]:
    return await stats.home_spools(db)


@router.get(
    "/home-filaments",
    name="Filament data for Home and Low Stock",
    description="Return filaments in ID order with dashboard labels, stock totals, and the oldest open order.",
    response_model=list[HomeFilament],
    response_model_exclude_none=True,
)
async def home_filaments(db: Annotated[AsyncSession, Depends(get_db_session)]) -> list[dict]:
    return await stats.home_filaments(db)


@router.get(
    "/usage",
    name="Filament usage over time",
    description=(
        "Aggregate filament consumption and cost into time buckets from the spool usage-event log "
        "(#81 / #50). Only real consumption events (use, measure) are counted. "
        "Timestamps without an offset are interpreted as UTC."
    ),
)
async def usage(
    db: Annotated[AsyncSession, Depends(get_db_session)],
    bucket: Annotated[
        UsageBucket,
        Query(description="Time-bucket granularity."),
    ] = UsageBucket.month,
    from_date: Annotated[
        datetime | None,
        Query(alias="from", description="Only include events at or after this time (inclusive)."),
    ] = None,
    to_date: Annotated[
        datetime | None,
        Query(alias="to", description="Only include events before this time (exclusive)."),
    ] = None,
) -> list[UsageStat]:
    try:
        from_utc = utc_timezone_naive(from_date) if from_date is not None else None
        to_utc = utc_timezone_naive(to_date) if to_date is not None else None
    except OverflowError as exc:
        raise HTTPException(status_code=422, detail="Usage range timestamps must fit within the UTC calendar.") from exc

    rows = await stats.usage_stats(db, bucket=bucket, from_date=from_utc, to_date=to_utc)
    return [UsageStat(**row) for row in rows]
