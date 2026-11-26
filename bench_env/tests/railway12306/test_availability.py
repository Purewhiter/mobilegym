"""
Railway12306 availability sampling and DeviceView unification tests.
"""

from __future__ import annotations

import copy
import datetime
import json
from pathlib import Path
from typing import Any

from bench_env.env.device_view import DeviceView
from bench_env.task.railway12306.app import (
    Railway12306,
    _catalog_available_trains,
    _catalog_route_candidates,
)


def _load_defaults() -> dict[str, Any]:
    path = Path(__file__).resolve().parents[3] / "apps" / "Railway12306" / "data" / "defaults.json"
    return json.loads(path.read_text(encoding="utf-8"))


DEFAULTS = _load_defaults()


def _timestamp_ms(date_str: str) -> int:
    dt = datetime.datetime.fromisoformat(f"{date_str}T00:00:00+00:00")
    return int(dt.timestamp() * 1000)


def _env_state(sim_today: str, rail_state: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "apps": {"railway12306": copy.deepcopy(DEFAULTS) if rail_state is None else rail_state},
        "os": {"time": {"timestamp": _timestamp_ms(sim_today)}},
    }


def _has_any_ticket(env_state: dict[str, Any], *, from_station: str, to_station: str, date: str) -> bool:
    sim_today_str = datetime.datetime.fromtimestamp(
        env_state["os"]["time"]["timestamp"] / 1000.0,
        tz=datetime.timezone.utc,
    ).date().isoformat()
    return bool(
        _catalog_available_trains(
            sim_today_str,
            from_station,
            to_station,
            date,
            False,
            app_state=env_state["apps"]["railway12306"],
        )
    )


class TestDeviceViewCatalogParity:
    def test_device_view_segment_counts_and_overrides(self):
        sim_today = "2026-04-09"
        date = "2026-04-12"
        candidates = _catalog_route_candidates("上海", "南京", True)
        assert candidates
        first = candidates[0]
        seat_key = next(iter(first["availability"].keys()))

        base_count = DeviceView("railway12306", {}).query(
            "segmentSeatCount",
            {
                "today": sim_today,
                "date": date,
                "trainCode": first["trainCode"],
                "from": first["fromCode"],
                "to": first["toCode"],
                "seatKey": seat_key,
            },
        )
        assert isinstance(base_count, int)

        key = f"{date}|{first['trainCode']}|{first['fromCode']}|{first['toCode']}|{seat_key}"
        overridden = DeviceView("railway12306", {"seatInventory": {key: 3}}).query(
            "segmentSeatCount",
            {
                "today": sim_today,
                "date": date,
                "trainCode": first["trainCode"],
                "from": first["fromCode"],
                "to": first["toCode"],
                "seatKey": seat_key,
            },
        )
        assert overridden == 3

        # Active order deducts from available count in DeviceView.
        with_order = DeviceView(
            "railway12306",
            {
                "seatInventory": {key: 3},
                "orders": [
                    {
                        "id": "ord_1",
                        "trainNo": first["trainCode"],
                        "fromStation": first["fromStation"],
                        "toStation": first["toStation"],
                        "date": date,
                        "status": "pending",
                        "tickets": [{"seatType": seat_key}],
                    }
                ],
            },
        ).query(
            "segmentSeatCount",
            {
                "today": sim_today,
                "date": date,
                "trainCode": first["trainCode"],
                "from": first["fromCode"],
                "to": first["toCode"],
                "seatKey": seat_key,
            },
        )
        assert with_order == 2

    def test_inspect_any_booking_target_uses_device_view_over_stale_page_trains(self):
        init = copy.deepcopy(DEFAULTS)
        init["clock"] = {"today": "2026-03-15", "nowHHmm": "10:00"}
        # Exhaust every seat on a route with a single train or inject 0 across all Shanghai->Nanjing trains?
        # Even simpler: check past departure time on today (23:59) -> DeviceView returns [] even though
        # stale page directTrains still contains a fake bookable train!
        init["clock"] = {"today": "2026-03-15", "nowHHmm": "23:59"}
        curr = copy.deepcopy(init)
        curr["lastQuerySummary"] = {"from": "上海", "to": "南京", "date": "2026-03-15", "count": 1}
        curr["queryState"] = {
            "directTrains": [
                {
                    "trainNo": "G7002",
                    "trainType": "G",
                    "fromStation": "上海",
                    "toStation": "南京",
                    "departTime": "08:30",
                    "arriveTime": "10:00",
                    "duration": "1小时30分",
                    "seats": [{"type": "二等", "price": 150, "count": 100}],
                }
            ],
            "transferPlans": [],
            "loading": False,
        }
        rail = Railway12306(curr, init=init)
        assert rail.inspect_any_booking_target(
            from_station="上海", to_station="南京", date="2026-03-15",
        ) == "no_ticket"

        # With an earlier clock (10:00), DeviceView sees real bookable trains even if page directTrains is empty.
        init["clock"] = {"today": "2026-03-15", "nowHHmm": "10:00"}
        curr["clock"] = {"today": "2026-03-15", "nowHHmm": "10:00"}
        curr["queryState"]["directTrains"] = []
        rail_live = Railway12306(curr, init=init)
        assert rail_live.inspect_any_booking_target(
            from_station="上海", to_station="南京", date="2026-03-15",
        ) == "bookable"


class TestBookableSampling:
    def test_list_bookable_trips_returns_only_bookable_candidates(self):
        env_state = _env_state("2026-04-09")
        candidates = Railway12306.list_bookable_trips(
            env_state,
            routes=[("上海", "南京"), ("广州", "深圳")],
            date_range_days=(1, 14),
            seat_types=["商务", "一等", "二等"],
            schedule_prefs=["earliest", "latest"],
            only_high_speed=True,
        )

        assert candidates
        for item in candidates[:20]:
            assert Railway12306.is_trip_bookable(
                env_state,
                item["from_station"],
                item["to_station"],
                item["date"],
                item["schedule_pref"],
                item["seat_type"],
                only_high_speed=True,
            )

    def test_sample_bookable_trip_returns_bookable_combo(self):
        import random

        env_state = _env_state("2026-04-09")
        sampled = Railway12306.sample_bookable_trip(env_state, random.Random(0))

        assert Railway12306.is_trip_bookable(
            env_state,
            sampled["from_station"],
            sampled["to_station"],
            sampled["date"],
            sampled["schedule_pref"],
            sampled["seat_type"],
            only_high_speed=True,
        )

    def test_sample_two_passenger_trip_returns_bookable_combo(self):
        import random

        env_state = _env_state("2026-04-09")
        sampled = Railway12306.sample_two_passenger_trip(env_state, random.Random(0))
        assert Railway12306.is_trip_bookable(
            env_state,
            sampled["from_station"],
            sampled["to_station"],
            sampled["date"],
            sampled["schedule_pref"],
            sampled["seat_type"],
            only_high_speed=True,
        )
        inv = Railway12306.build_two_passenger_seat_inventory(
            env_state,
            from_station=sampled["from_station"],
            to_station=sampled["to_station"],
            date=sampled["date"],
            schedule_pref=sampled["schedule_pref"],
            seat_type=sampled["seat_type"],
        )
        assert any(v == 1 for v in inv.values())

    def test_latest_order_return_route_has_ticket_for_multiple_tomorrows(self):
        latest_ticket = Railway12306(DEFAULTS).my_latest_ticket
        from_city = Railway12306._station_to_city(latest_ticket["toStation"])
        to_city = Railway12306._station_to_city(latest_ticket["fromStation"])

        for sim_today in ("2025-03-15", "2025-07-04", "2026-04-09", "2026-04-16"):
            env_state = _env_state(sim_today)
            tomorrow = (
                datetime.date.fromisoformat(sim_today) + datetime.timedelta(days=1)
            ).isoformat()
            assert _has_any_ticket(
                env_state,
                from_station=from_city,
                to_station=to_city,
                date=tomorrow,
            ), f"expected return route {from_city}->{to_city} to stay bookable on {tomorrow}"
