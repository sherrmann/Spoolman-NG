"""Opt-in monthly usage-history benchmark (#626). Run with SPOOLMAN_PERF=1.

The all-history and seven-day cases use the same deterministic seed. Both verify
the exact month labels and compare signed usage totals with the seeded values.
"""

from datetime import datetime, timedelta, timezone
from functools import partial

import pytest
from httpx import AsyncClient
from sqlalchemy import insert, select

from spoolman import extra_field_registry
from spoolman.database import database as db_module
from spoolman.database import models
from tests.integration.conftest import QueryCounter
from tests.integration.test_perf_harness import _measure, _report, _seed
from tests.integration.test_perf_harness import pytestmark as benchmark_marks

pytestmark = benchmark_marks

USAGE_SPOOLS = 300
USAGE_FILAMENTS = 32
USAGE_EVENTS = 120_000
USAGE_DAYS = 584
USAGE_START = datetime(2024, 1, 1, tzinfo=timezone.utc)
USAGE_BATCH = 2_000


async def _seed_usage_events() -> dict[datetime, float]:
    """Insert deterministic events and track the grams that count on each UTC day."""
    pattern = (("use", 32.0), ("measure", 16.5), ("update", 191.0), ("use", -8.25), ("measure", -1.5))
    days = [USAGE_START + timedelta(days=offset) for offset in range(USAGE_DAYS)]
    daily_grams = dict.fromkeys(days, 0.0)
    async with db_module.get_session_maker()() as db:
        spool_ids = (await db.scalars(select(models.Spool.id).order_by(models.Spool.id))).all()
        assert len(spool_ids) == USAGE_SPOOLS
        statement = insert(models.SpoolUsageEvent.__table__)
        for start in range(0, USAGE_EVENTS, USAGE_BATCH):
            events = []
            for i in range(start, min(start + USAGE_BATCH, USAGE_EVENTS)):
                day = days[i % USAGE_DAYS]
                event_type, delta = pattern[(i + i // USAGE_SPOOLS) % len(pattern)]
                events.append(
                    {
                        "spool_id": spool_ids[i % USAGE_SPOOLS],
                        "time": day.replace(tzinfo=None) + timedelta(seconds=i // USAGE_DAYS),
                        "event_type": event_type,
                        "delta": delta,
                        "measured_weight": 800.0 + i % 19 if event_type == "measure" else None,
                    },
                )
                if event_type != "update":
                    daily_grams[day] += delta
            await db.execute(statement, events)
        await db.commit()
    return daily_grams


async def test_usage_history_perf(
    client: AsyncClient,
    query_counter: QueryCounter,
    capsys: pytest.CaptureFixture[str],
) -> None:
    counts = await _seed(n_spools=USAGE_SPOOLS, n_filaments=USAGE_FILAMENTS)
    daily_grams = await _seed_usage_events()

    async def fetch_usage(params: dict[str, str], expected: dict[str, float]) -> tuple[int, int]:
        response = await client.get("/api/v1/stats/usage", params=params)
        assert response.status_code == 200, response.text[:200]
        items = response.json()
        periods = [item["period"] for item in items]
        assert periods == sorted(expected)
        assert [item["consumed_weight"] for item in items] == pytest.approx([expected[period] for period in periods])
        return len(response.content), len(items)

    end = USAGE_START + timedelta(days=USAGE_DAYS)
    windows = (
        ("usage history, month, all history", None),
        ("usage history, month, seven days", end - timedelta(days=7)),
    )
    rows = []
    for name, start in windows:
        params = {"bucket": "month"}
        if start is not None:
            params.update({"from": start.isoformat(), "to": end.isoformat()})
        expected: dict[str, float] = {}
        for day, grams in daily_grams.items():
            if start is None or start <= day < end:
                period = day.strftime("%Y-%m")
                expected[period] = expected.get(period, 0.0) + grams
        note = f"{len(expected)} periods, {sum(expected.values()):,.2f} g"
        if start is None:
            note += f" from {USAGE_EVENTS:,} events over {USAGE_DAYS} UTC days"
        rows.append(await _measure(name, partial(fetch_usage, params, expected), query_counter, note))

    _report(rows, counts, capsys)
    extra_field_registry.extra_field_cache.clear()
