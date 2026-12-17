"""Historical usage statistics derived from the spool usage-event log (#81).

The event log (#50) persists every used_weight change with a timestamp and signed delta. This module
aggregates those into time buckets (day/week/month/year) for a consumption-and-cost-over-time view.

The database provides daily totals. Python applies the same calendar rules to those totals on
each database.
"""

from datetime import date, datetime, timedelta
from enum import Enum

from sqlalchemy import Date, Float, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from spoolman.database import filament, models

# Only real consumption events count toward usage stats; administrative resets/updates/transfers are
# excluded so a "reset usage" doesn't read as a huge negative consumption spike.
_CONSUMPTION_EVENT_TYPES = ("use", "measure")


async def home_spools(db: AsyncSession) -> list[dict]:
    """Read the active spool fields used by the Home dashboard in spool-ID order."""
    spool = models.Spool
    stmt = (
        select(
            spool.id,
            spool.filament_id,
            func.coalesce(spool.initial_weight, models.Filament.weight).label("initial_weight"),
            spool.used_weight,
            spool.location,
            spool.price,
            spool.registered,
            spool.last_used,
        )
        .select_from(spool)
        .outerjoin(spool.filament)
        .where(or_(spool.archived.is_(False), spool.archived.is_(None)))
        .order_by(spool.id)
    )
    rows = []
    for result in (await db.execute(stmt)).mappings():
        row = dict(result)
        initial = row["initial_weight"]
        used = row.pop("used_weight")
        row["remaining_weight"] = None if initial is None else max(initial - used, 0)
        rows.append(row)
    return rows


async def home_filaments(db: AsyncSession) -> list[dict]:
    """Read compact catalog rows with the same stock and order data as the filament list."""
    material = models.Filament
    stmt = (
        select(
            material.id,
            material.name,
            material.material,
            material.price,
            material.color_hex,
            material.multi_color_hexes,
            material.multi_color_direction,
            material.low_stock_threshold,
            models.Vendor.id.label("vendor_id"),
            models.Vendor.name.label("vendor_name"),
        )
        .select_from(material)
        .outerjoin(material.vendor)
        .order_by(material.id)
    )
    rows = [dict(row) for row in (await db.execute(stmt)).mappings()]
    ids = [row["id"] for row in rows]
    aggregates = await filament.get_aggregates(db, ids)
    orders = await filament.get_on_order(db, ids)
    for row in rows:
        vendor_id = row.pop("vendor_id")
        vendor_name = row.pop("vendor_name")
        if vendor_id is not None:
            row["vendor"] = {"id": vendor_id, "name": vendor_name}
        row["remaining_weight"] = aggregates[row["id"]][1]
        if order := orders.get(row["id"]):
            order_id, ordered_at = order
            row["on_order"] = {"order_id": order_id, "ordered_at": ordered_at}
    return rows


class UsageBucket(Enum):
    """Granularity of the usage-stats time buckets."""

    day = "day"
    week = "week"
    month = "month"
    year = "year"


def bucket_key(day: date, bucket: UsageBucket) -> str:
    """Return the period label a day falls into, for the given granularity.

    Pure and dialect-independent: day -> YYYY-MM-DD, week -> the Monday's YYYY-MM-DD, month ->
    YYYY-MM, year -> YYYY.
    """
    if bucket == UsageBucket.year:
        return day.strftime("%Y")
    if bucket == UsageBucket.month:
        return day.strftime("%Y-%m")
    if bucket == UsageBucket.week:
        monday = day - timedelta(days=day.weekday())
        return monday.strftime("%Y-%m-%d")
    return day.strftime("%Y-%m-%d")


async def usage_stats(
    db: AsyncSession,
    *,
    bucket: UsageBucket,
    from_date: datetime | None = None,
    to_date: datetime | None = None,
) -> list[dict]:
    """Aggregate filament consumption (grams) and cost into time buckets (#81).

    consumed_weight is the net sum of used_weight deltas for consumption events in the bucket. cost is
    that weight priced at each spool's price-per-gram (effective price over its net weight), skipped
    when the price or net weight is unknown. The effective price is the spool's own price falling back
    to the filament price, matching how the client values a spool. Buckets are returned in
    chronological order.
    """
    event = models.SpoolUsageEvent
    spool = models.Spool
    filament = models.Filament
    # SQLite's CAST AS DATE yields a number. Its date() function returns the UTC day as text.
    event_day = func.date(event.time) if db.get_bind().dialect.name == "sqlite" else cast(event.time, Date)
    price = func.coalesce(spool.price, filament.price)
    net_weight = func.coalesce(spool.initial_weight, filament.weight)
    # Without the result type, SQLAlchemy casts the denominator to NUMERIC on asyncpg.
    # CockroachDB rejects division between FLOAT and DECIMAL inside this aggregate.
    cost_per_gram = price / func.nullif(net_weight, 0.0, type_=Float)
    stmt = (
        select(
            event_day,
            func.sum(event.delta),
            func.coalesce(func.sum(event.delta * cost_per_gram), 0.0),
        )
        .join(spool, event.spool_id == spool.id)
        .join(filament, spool.filament_id == filament.id)
        .where(event.event_type.in_(_CONSUMPTION_EVENT_TYPES))
        .group_by(event_day)
    )
    if from_date is not None:
        stmt = stmt.where(event.time >= from_date)
    if to_date is not None:
        stmt = stmt.where(event.time < to_date)

    buckets: dict[str, dict] = {}
    for raw_day, consumed_weight, cost in (await db.execute(stmt)).all():
        day = date.fromisoformat(raw_day) if isinstance(raw_day, str) else raw_day
        key = bucket_key(day, bucket)
        agg = buckets.setdefault(key, {"period": key, "consumed_weight": 0.0, "cost": 0.0})
        agg["consumed_weight"] += float(consumed_weight)
        agg["cost"] += float(cost)

    return [buckets[key] for key in sorted(buckets)]
