"""
Railway12306 app state accessor.

Catalog schedules, transfers, seat availability PRNG, and session seat
inventory/order reservations are served by ``apps/Railway12306/device`` through
``DeviceView("railway12306", ...)``; Python never reads ``trainCatalog.json``
or duplicates the seat PRNG.
"""

from __future__ import annotations

from collections import defaultdict
import datetime
import functools
import re
from typing import Any, List, Literal, Optional

from bench_env.env.device_view import DeviceView
from bench_env.task.base import BaseApp
from bench_env.task.contacts.app import Contacts
from bench_env.task.judge import JudgeInput
from bench_env.task.utils import sim_datetime, sim_today


QueryPreference = Literal["earliest", "latest", "fastest"]
TripDirection = Literal["from", "to"]
BookingTargetStatus = Literal["bookable", "no_ticket", "not_ready"]

_SEAT_TYPE_TO_KEY = {
    "商务": "businessSeat",
    "一等": "firstClass",
    "二等": "secondClass",
}


def _is_generated_count_sellable(count: int | None) -> bool:
    return count == -1 or (count is not None and count > 0)


def _railway_view_state(app_state: dict[str, Any] | None) -> dict[str, Any]:
    """Extract only inventory/clock-relevant fields for DeviceView caching."""
    if not isinstance(app_state, dict):
        return {}
    out: dict[str, Any] = {}
    if isinstance(app_state.get("orders"), list):
        out["orders"] = app_state["orders"]
    if isinstance(app_state.get("seatInventory"), dict):
        out["seatInventory"] = app_state["seatInventory"]
    if isinstance(app_state.get("clock"), dict):
        out["clock"] = app_state["clock"]
    return out


def _env_railway_state(env_state: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(env_state, dict):
        return {}
    apps = env_state.get("apps")
    if isinstance(apps, dict) and isinstance(apps.get("railway12306"), dict):
        return apps["railway12306"]
    return {}


@functools.lru_cache(maxsize=None)
def _catalog_route_candidates(
    from_station: str,
    to_station: str,
    only_high_speed: bool = False,
) -> tuple[dict[str, Any], ...]:
    rows = DeviceView("railway12306", {}).query(
        "routeCandidates",
        {
            "from": from_station,
            "to": to_station,
            "onlyHighSpeed": bool(only_high_speed),
        },
    )
    return tuple(rows or ())


def _catalog_available_trains(
    sim_today_str: str,
    from_station: str,
    to_station: str,
    date: str,
    only_high_speed: bool,
    *,
    app_state: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], ...]:
    rows = DeviceView("railway12306", _railway_view_state(app_state)).query(
        "availableTrains",
        {
            "today": sim_today_str,
            "from": from_station,
            "to": to_station,
            "date": date,
            "onlyHighSpeed": bool(only_high_speed),
        },
    )
    return tuple(rows or ())

# ── Shared parameter specs (used by multiple tasks) ────────────────
# values dict: {display_text: internal_value}

SCHEDULE_PREF_PARAM: dict[str, Any] = {
    "type": "enum",
    "values": {"最早": "earliest", "最晚": "latest"},
    "default": "earliest",
    "description": "班次偏好",
}

SEAT_TYPE_PARAM: dict[str, Any] = {
    "type": "enum",
    "values": {"商务座": "商务", "一等座": "一等", "二等座": "二等"},
    "default": "二等",
    "description": "席别",
}

HOT_ROUTE_CHOICES = [
    ("上海", "南京"),
    ("南京", "上海"),
    ("北京", "上海"),
    ("广州", "深圳"),
    ("杭州东", "上海虹桥"),
]

G_PREFIX_DISTRACTOR_ROUTE_CHOICES = [
    ("广州", "深圳"),   # C6751/C7001/C7005... + D7577 < G6501，最强 C 干扰
    ("天津", "北京"),   # D/K/Z + C2602/C2604/C2606 < G8852，有 C 干扰
    ("成都", "合肥"),   # 9 趟 D < G1888
    ("广州", "昆明"),   # 8 趟 D < G2966
    ("南京", "上海"),   # D + K/Z/数字混杂 < G7029
]

NEW_PASSENGER_PROFILES = [
    {"name": "周若涵", "id_no": "320106199612183428", "phone": "13912345678"},
    {"name": "陈景然", "id_no": "110101199904261713", "phone": "13712345678"},
    {"name": "林知远", "id_no": "440106199808073516", "phone": "13612345678"},
]

RAIL_QUERY_CHANGES = [
    "railway12306.searchForm",
    "railway12306.searchHistory",
    "railway12306.lastQuerySummary",
    "railway12306.queryState",
    "railway12306.stationSelectTarget",
    "railway12306.directTrains",
    "railway12306.from",
    "railway12306.to",
    "railway12306.date",
]
RAIL_BOOKING_CHANGES = RAIL_QUERY_CHANGES + [
    "railway12306.selectedTrain",
    "railway12306.lastPickedTrain",
    "railway12306.orders",
]


class Railway12306(BaseApp):
    """
    Railway12306 app state accessor.
    Wraps the raw state dictionary from the Railway12306 app context.
    """

    G_PREFIX_DISTRACTOR_ROUTE_CHOICES = G_PREFIX_DISTRACTOR_ROUTE_CHOICES

    # =========================================================================
    # Generic helpers
    # =========================================================================

    @staticmethod
    def _norm_text(value: str) -> str:
        text = value.strip().lower()
        text = re.sub(r"\s+", "", text)
        return text.replace("－", "-").replace("—", "-").replace("–", "-")

    @staticmethod
    def parse_hhmm(value: str) -> int:
        matched = re.fullmatch(r"(\d{1,2}):(\d{2})", value.strip())
        if not matched:
            raise ValueError(f"Invalid HH:MM format: {value!r}")
        hour = int(matched.group(1))
        minute = int(matched.group(2))
        # Allow 24:00 as a special boundary representing midnight (end of day).
        if hour == 24 and minute == 0:
            return 24 * 60
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise ValueError(f"Invalid time: {value!r}")
        return hour * 60 + minute

    @staticmethod
    def parse_duration_minutes(value: str) -> int:
        text = value.strip()
        hour_match = re.search(r"(\d+)\s*小时", text)
        minute_match = re.search(r"(\d+)\s*分", text)
        if not hour_match and not minute_match:
            raise ValueError(f"Invalid duration format: {value!r}")
        hours = int(hour_match.group(1)) if hour_match else 0
        minutes = int(minute_match.group(1)) if minute_match else 0
        return hours * 60 + minutes

    @staticmethod
    def extract_train_no(text: str) -> str:
        """Extract train number from text. Returns empty string if not found
        (expected when parsing Agent answers that may not contain a train number).
        """
        matched = re.search(r"([GDKTZC])\s*(\d{1,5})", text, flags=re.IGNORECASE)
        if not matched:
            return ""
        return f"{matched.group(1).upper()}{matched.group(2)}"

    @classmethod
    def _station_matches(cls, query: str, actual: str) -> bool:
        """站名匹配：城市名模糊匹配，具体站名精确匹配。

        - query="杭州", actual="杭州东"   → True  （城市级匹配）
        - query="上海", actual="上海松江" → True  （城市级匹配，区县站名）
        - query="杭州东", actual="杭州东" → True  （精确匹配）
        - query="杭州东", actual="杭州南" → False （具体站名不同）
        - query="杭州", actual="杭州"    → True
        """
        norm = cls._norm_text
        if norm(query) == norm(actual):
            return True
        query_city = cls._station_to_city(query)
        if norm(query) != norm(query_city):
            return False
        return actual.strip().startswith(query_city)

    @staticmethod
    def is_high_speed_train(train: dict[str, Any]) -> bool:
        """高铁 = G 字头。D（动车）和 C（城际）不算高铁。"""
        return str(train["trainType"]).upper() == "G"

    @staticmethod
    def sample_route_pair(env_state: dict[str, Any], rng) -> dict[str, str]:
        from_station, to_station = rng.choice(HOT_ROUTE_CHOICES)
        return {"from_station": from_station, "to_station": to_station}

    @staticmethod
    def sample_g_prefix_distractor_route(env_state: dict[str, Any], rng) -> dict[str, str]:
        from_city, to_city = rng.choice(G_PREFIX_DISTRACTOR_ROUTE_CHOICES)
        return {"from_city": from_city, "to_city": to_city}

    @staticmethod
    def list_bookable_trips(
        env_state: dict[str, Any], *,
        routes: list[tuple[str, str]],
        date_range_days: tuple[int, int],
        seat_types: list[str],
        schedule_prefs: list[str],
        only_high_speed: bool = True,
        min_distinct_trains: int = 1,
    ) -> list[dict[str, str]]:
        """枚举在 DeviceServer catalog+PRNG+会话库存 下可成功购票的参数组合。"""
        sim_today_str = sim_today(env_state.get("os") or {}).isoformat()
        view_state = _railway_view_state(_env_railway_state(env_state))
        args: dict[str, Any] = {
            "today": sim_today_str,
            "routes": [[f, t] for f, t in routes],
            "dateRangeDays": [int(date_range_days[0]), int(date_range_days[1])],
            "seatTypes": list(seat_types),
            "schedulePrefs": list(schedule_prefs),
            "onlyHighSpeed": bool(only_high_speed),
        }
        if min_distinct_trains > 1:
            args["minDistinctTrains"] = int(min_distinct_trains)
        result = DeviceView("railway12306", view_state).query("bookableTrips", args)
        return [dict(item) for item in (result or [])]

    @staticmethod
    def is_trip_bookable(
        env_state: dict[str, Any],
        from_station: str,
        to_station: str,
        date: str,
        schedule_pref: str,
        seat_type: str,
        *,
        only_high_speed: bool = True,
    ) -> bool:
        """判定给定路线/日期/偏好/席别是否必然存在可下单目标车次。"""
        if seat_type not in _SEAT_TYPE_TO_KEY:
            return False
        sim_today_str = sim_today(env_state.get("os") or {}).isoformat()
        view_state = _railway_view_state(_env_railway_state(env_state))
        return bool(
            DeviceView("railway12306", view_state).query(
                "isTripBookable",
                {
                    "today": sim_today_str,
                    "from": from_station,
                    "to": to_station,
                    "date": date,
                    "schedulePref": schedule_pref,
                    "seatType": seat_type,
                    "onlyHighSpeed": bool(only_high_speed),
                },
            )
        )

    @staticmethod
    def _hot_bookable_trips(
        env_state: dict[str, Any], *, min_distinct_trains: int = 1,
    ) -> list[dict[str, str]]:
        return Railway12306.list_bookable_trips(
            env_state,
            routes=HOT_ROUTE_CHOICES,
            date_range_days=(1, 14),
            seat_types=["商务", "一等", "二等"],
            schedule_prefs=["earliest", "latest"],
            only_high_speed=True,
            min_distinct_trains=min_distinct_trains,
        )

    @staticmethod
    def sample_bookable_trip(env_state: dict[str, Any], rng) -> dict[str, str]:
        candidates = Railway12306._hot_bookable_trips(env_state)
        if not candidates:
            raise RuntimeError("No bookable trip in HOT_ROUTE_CHOICES × 14 days")
        return rng.choice(candidates)

    @staticmethod
    def sample_two_passenger_trip(env_state: dict[str, Any], rng) -> dict[str, str]:
        candidates = Railway12306._hot_bookable_trips(env_state, min_distinct_trains=2)
        if not candidates:
            raise RuntimeError("No two-passenger bookable trip in HOT_ROUTE_CHOICES × 14 days")
        return rng.choice(candidates)

    @staticmethod
    def build_two_passenger_seat_inventory(
        env_state: dict[str, Any], *, from_station: str, to_station: str,
        date: str, schedule_pref: str, seat_type: str,
    ) -> dict[str, int]:
        railway = _env_railway_state(env_state)
        today = (
            railway["clock"]["today"]
            if isinstance(railway.get("clock"), dict) and railway["clock"].get("today")
            else sim_today(env_state.get("os") or {}).isoformat()
        )
        inventory = DeviceView("railway12306", {}).query(
            "twoPassengerSeatInventory",
            {
                "today": today,
                "from": from_station,
                "to": to_station,
                "date": date,
                "schedulePref": schedule_pref,
                "seatType": seat_type,
            },
        )
        return dict(inventory or {})

    @staticmethod
    def sample_my_ticket_date(env_state: dict[str, Any], rng) -> str:
        rail = Railway12306(env_state["apps"]["railway12306"])
        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for ticket in rail.my_tickets():
            grouped[ticket["date"]].append(ticket)
        unique_dates = [date for date, tickets in grouped.items() if len(tickets) == 1]
        all_dates = list(grouped.keys())
        candidates = sorted(unique_dates, reverse=True) or sorted(all_dates, reverse=True)
        return rng.choice(candidates)

    @staticmethod
    def sample_future_travel_date(env_state: dict[str, Any], rng) -> str:
        """Sample a future travel date that is likely to be queryable in the app.

        We intentionally sample a wider window than the generic 1-14 days sampler,
        because some tasks use explicit dates like "4月1号" and the simulator
        is not restricted to a 14-day sale window (mock fallback works for any date).
        """
        base = sim_today((env_state.get("os") or {}))
        offset = rng.choice(range(1, 31))  # next 1-30 days
        return (base + datetime.timedelta(days=offset)).isoformat()

    @staticmethod
    def sample_passenger_pair(env_state: dict[str, Any], rng) -> dict[str, str]:
        rail = Railway12306(env_state["apps"]["railway12306"])
        picked = rng.sample(rail.passenger_names, 2)
        return {"name": picked[0], "name2": picked[1]}

    @staticmethod
    def sample_new_passenger_profile(env_state: dict[str, Any], rng) -> dict[str, str]:
        picked = rng.choice(NEW_PASSENGER_PROFILES)
        return {"name": picked["name"], "id_no": picked["id_no"], "phone": picked["phone"]}

    # =========================================================================
    # User / account
    # =========================================================================

    @property
    def user(self) -> dict[str, Any]:
        return self.get("user")

    @property
    def user_name(self) -> str:
        return self.user["name"]

    @property
    def account(self) -> dict[str, Any]:
        return self.get("account")

    @property
    def auth(self) -> dict[str, Any]:
        return self.get("auth")

    @property
    def login_user(self) -> dict[str, Any] | None:
        return self.get("loginUser")

    @property
    def is_logged_in(self) -> bool:
        return bool(self.get("isLoggedIn"))

    @property
    def account_username(self) -> str:
        personal = self.account["personalInfo"]
        return personal["username"].strip()

    def account_by_phone(self, phone: str) -> dict[str, Any] | None:
        target = str(phone)
        for account in self.auth["accounts"]:
            if str(account["phone"]) == target:
                return account
        return None

    def account_by_username(self, username: str) -> dict[str, Any] | None:
        target = str(username)
        for account in self.auth["accounts"]:
            if str(account["username"]) == target:
                return account
        return None

    @staticmethod
    def mask_name(raw: str) -> str:
        """12306 注册后姓名脱敏：保留首字 + '**'。"""
        s = re.sub(r"\s+", "", str(raw).strip())
        if len(s) <= 1:
            return f"{s}**" if s else ""
        return f"{s[:1]}**"

    @staticmethod
    def mask_phone(raw: str) -> str:
        """12306 注册后手机号脱敏：前3后4，中间 ****。"""
        digits = re.sub(r"\D+", "", str(raw))
        if len(digits) < 7:
            return digits
        return f"{digits[:3]}****{digits[-4:]}"

    @property
    def real_name_verified(self) -> bool:
        return bool(self.user["realNameVerified"])

    # =========================================================================
    # Search / query
    # =========================================================================

    @property
    def search_form(self) -> dict[str, Any]:
        return self.get("searchForm")

    @property
    def from_station(self) -> str:
        return self.search_form["from"]

    @property
    def to_station(self) -> str:
        return self.search_form["to"]

    @property
    def last_query_summary(self) -> dict[str, Any]:
        return self.get("lastQuerySummary")

    @classmethod
    def _search_station_matches(cls, expected: str, actual: str) -> bool:
        """Search-form station matching with city-level tolerance.

        This is stricter than generic route matching:
        - "南京"    vs "南京南"  -> True
        - "南京南"  vs "南京"    -> True
        - "南京南"  vs "南京西"  -> False
        """
        norm = cls._norm_text
        if norm(expected) == norm(actual):
            return True

        expected_city = cls._station_to_city(expected)
        actual_city = cls._station_to_city(actual)
        if norm(expected_city) != norm(actual_city):
            return False

        expected_is_city = norm(expected) == norm(expected_city)
        actual_is_city = norm(actual) == norm(actual_city)
        return expected_is_city or actual_is_city

    def has_searched(
        self,
        *,
        from_station: str | None = None,
        to_station: str | None = None,
        date: str | None = None,
    ) -> bool:
        """Agent 在本次任务中是否执行过车次查询。

        When route/date parameters are provided, the latest query must also
        match that search context. Station matching allows city-level searches
        to satisfy specific-station requests (e.g. task="南京南", searched="南京").
        """
        current = self.last_query_summary
        if not current:
            return False
        init = self.init.last_query_summary if self.init else None
        if not init:
            searched = True
        else:
            searched = current != init
        if not searched:
            return False

        if from_station is not None and not self._search_station_matches(
            from_station, str(current["from"])
        ):
            return False
        if to_station is not None and not self._search_station_matches(
            to_station, str(current["to"])
        ):
            return False
        if date is not None and str(current["date"]) != date:
            return False
        return True

    def check_searched(
        self,
        *,
        from_station: str,
        to_station: str,
        date: str,
        field: str = "query.searched",
    ) -> dict[str, Any]:
        """验证 Agent 是否查询了目标路线/日期。"""
        searched = self.has_searched(
            from_station=from_station, to_station=to_station, date=date,
        )
        expected = f"{from_station}→{to_station} {date}"
        return {
            "field": field,
            "expected": expected,
            "actual": expected if searched else "未查询目标路线/日期",
            "passed": searched,
        }

    @property
    def query_state(self) -> dict[str, Any]:
        return self.get("queryState")

    @property
    def direct_trains(self) -> List[dict[str, Any]]:
        return self.query_state["directTrains"]

    def _device_direct_trains(
        self,
        from_station: str,
        to_station: str,
        date: str,
        *,
        prefer_init: bool = False,
    ) -> list[dict[str, Any]] | None:
        """Read direct trains from DeviceView when the snapshot carries a device clock.

        Returns None when the OD is outside the offline catalog (live API fallback)
        or when the snapshot is a synthetic offline test fixture without a clock.
        """
        candidates = (
            (self._init_state, self._state) if prefer_init else (self._state, self._init_state)
        )
        for state in candidates:
            if not isinstance(state, dict):
                continue
            if "clock" not in state and "seatInventory" not in state:
                continue
            if not isinstance(state.get("clock"), dict):
                continue
            trains = DeviceView("railway12306", _railway_view_state(state)).query(
                "directTrains",
                {"from": from_station, "to": to_station, "date": date},
            )
            return trains if isinstance(trains, list) else None
        return None

    def _device_direct_trains_for_last_query(self) -> list[dict[str, Any]] | None:
        summary = self.last_query_summary
        if not isinstance(summary, dict):
            return None
        from_station = str(summary.get("from") or "")
        to_station = str(summary.get("to") or "")
        date = str(summary.get("date") or "")
        if not (from_station and to_station and date):
            return None
        # Real app searches always record `count` in `lastQuerySummary`; synthetic
        # live-test injections that override page `directTrains` omit `count`.
        if "count" not in summary:
            return None
        return self._device_direct_trains(from_station, to_station, date)

    def pick_trains(
        self,
        preference: QueryPreference,
        *,
        only_high_speed: bool = False,
    ) -> list[dict[str, Any]]:
        """返回按 preference 并列最优的所有车次。

        - earliest / latest：按发车时刻
        - fastest：按历时

        并列车次全部返回（可能 1 个或多个），供判定层用
        ``build_best_match_answer_checks`` 接受任一并列答案。
        """
        device_trains = self._device_direct_trains_for_last_query()
        trains = device_trains if device_trains is not None else self.direct_trains
        if only_high_speed:
            trains = [t for t in trains if self.is_high_speed_train(t)]
        assert trains, (
            f"Task bug: no trains to pick from (preference={preference!r}, "
            f"only_high_speed={only_high_speed}); 任务参数采样不应出现无候选车次的路线"
        )

        def key_of(t: dict[str, Any]) -> int:
            if preference == "earliest":
                return self.parse_hhmm(t["departTime"])
            if preference == "latest":
                return -self.parse_hhmm(t["departTime"])
            if preference == "fastest":
                return self.parse_duration_minutes(t["duration"])
            raise ValueError(f"Unknown preference: {preference!r}")

        best = min(key_of(t) for t in trains)
        return [t for t in trains if key_of(t) == best]

    def nearest_departing_train(self, current_ms: int) -> dict[str, Any]:
        current_dt = sim_datetime({"time": current_ms})
        current_minutes = current_dt.hour * 60 + current_dt.minute
        device_trains = self._device_direct_trains_for_last_query()
        source_trains = device_trains if device_trains is not None else self.direct_trains
        trains = sorted(
            source_trains,
            key=lambda train: (self.parse_hhmm(train["departTime"]), train["trainNo"]),
        )
        future_trains = [
            train for train in trains if self.parse_hhmm(train["departTime"]) >= current_minutes
        ]
        if future_trains:
            return future_trains[0]
        if trains:
            return trains[0]
        raise ValueError("No direct trains found in query state")

    def trains_for_route(
        self,
        from_station: str,
        to_station: str,
        *,
        only_high_speed: bool = False,
        trains_override: list[dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        """直达车次中按路线过滤的结果（城市级模糊匹配）。

        - "杭州" 匹配 "杭州东"（城市级）
        - "杭州东" 不匹配 "杭州南"（具体站名要精确）
        """
        trains = [
            t for t in (self.direct_trains if trains_override is None else trains_override)
            if self._station_matches(from_station, str(t["fromStation"]))
            and self._station_matches(to_station, str(t["toStation"]))
        ]
        if only_high_speed:
            trains = [t for t in trains if self.is_high_speed_train(t)]
        return trains

    @staticmethod
    def has_sellable_seat(
        train: dict[str, Any],
        seat_type: str | None = None,
        *, min_count: int = 1,
    ) -> bool:
        """车次是否有可售席别（候补不算）。

        - ``seat_type=None``：只要任一席别可售即为 True（用于"整列售罄"过滤）
        - 传入 ``seat_type``：指定席别有票才为 True

        余票 ``count`` 字段编码（来自前端 SeatInfo，上游有多套来源）：
          - ``None``  → JS 侧 ``Infinity`` 经 JSON 序列化后的形式，表示余票充足
          - 正数      → 精确余票
          - ``0``     → 售罄（前端可能同时置 ``canWaitlist=true`` 表示可候补，此处一律不算可售）
          - ``-1``    → 候补（trainService fallback 路径遗留编码，同样不算可售）
        """
        for seat in train["seats"]:
            if seat_type is not None and str(seat["type"]) != seat_type:
                continue
            count = seat["count"]
            if count is None or count >= min_count:
                return True
        return False

    def pick_train_for_route_strict(
        self,
        preference: QueryPreference,
        *,
        from_station: str,
        to_station: str,
        only_high_speed: bool = False,
        seat_type: str | None = None,
        min_count: int = 1,
        trains_override: list[dict[str, Any]] | None = None,
    ) -> Optional[dict[str, Any]]:
        """Rank only trains with enough tickets in the requested class.

        Returns None when no trains match (route/high-speed filter 过滤后为空，
        或整列售罄后为空)。调用方可用 has_searched() 区分"没查"和"查了但无匹配"。
        """
        trains = [
            t for t in self.trains_for_route(
                from_station, to_station, only_high_speed=only_high_speed, trains_override=trains_override,
            )
            if self.has_sellable_seat(t, seat_type=seat_type, min_count=min_count)
        ]
        if not trains:
            return None

        def _earliest_key(train: dict[str, Any]) -> tuple[int, str]:
            return (self.parse_hhmm(train["departTime"]), train["trainNo"])

        def _latest_key(train: dict[str, Any]) -> tuple[int, str]:
            return (-self.parse_hhmm(train["departTime"]), train["trainNo"])

        def _fastest_key(train: dict[str, Any]) -> tuple[int, int, str]:
            return (
                self.parse_duration_minutes(train["duration"]),
                self.parse_hhmm(train["departTime"]),
                train["trainNo"],
            )

        if preference == "earliest":
            return min(trains, key=_earliest_key)
        if preference == "latest":
            return min(trains, key=_latest_key)
        if preference == "fastest":
            return min(trains, key=_fastest_key)
        raise ValueError(f"Unknown preference: {preference!r}")

    @staticmethod
    def train_seat_price(train: dict[str, Any], seat_type: str) -> float:
        """获取车次指定席别（如 ``二等``）的票价。缺失时抛错。"""
        target = str(seat_type).strip()
        for seat in train.get("seats") or []:
            if str(seat.get("type") or "").strip() == target:
                price = seat.get("price")
                if price is None:
                    break
                return float(price)
        raise ValueError(f"train {train.get('trainNo')} has no seat priced for {seat_type!r}")

    def earliest_high_speed_train(
        self,
        from_station: str,
        to_station: str,
        *,
        date: str | None = None,
        require_sellable: bool = False,
    ) -> dict[str, Any] | None:
        """同路线最早 G 字头车次；优先读 DeviceView，可选过滤"有任意可售席别"。"""
        query_date = date or str((self.last_query_summary or {}).get("date") or "")
        trains_override = (
            self._device_direct_trains(from_station, to_station, query_date)
            if query_date
            else None
        )
        trains = self.trains_for_route(
            from_station, to_station, only_high_speed=True, trains_override=trains_override,
        )
        if require_sellable:
            trains = [t for t in trains if self.has_sellable_seat(t)]
        if not trains:
            return None
        return min(
            trains,
            key=lambda t: (self.parse_hhmm(t["departTime"]), str(t["trainNo"])),
        )

    def cheapest_high_speed_seat_price(
        self,
        from_station: str,
        to_station: str,
        date: str,
    ) -> float | None:
        """返回指定路线/日期下可售高铁座位中的最低票价。"""
        summary = self.last_query_summary or {}
        if str(summary.get("date") or "") != str(date):
            return None
        trains_override = self._device_direct_trains(from_station, to_station, date)
        trains = self.trains_for_route(
            from_station, to_station, trains_override=trains_override,
        )
        prices = [
            float(seat["price"])
            for train in trains
            if self.is_high_speed_train(train)
            for seat in (train.get("seats") or [])
            if float(seat.get("price") or 0) > 0
            and (seat.get("count") is None or seat.get("count") > 0)
        ]
        if not prices:
            return None
        return min(prices)

    @classmethod
    def for_booking(cls, input: JudgeInput) -> Railway12306:
        initial = input.apps_init["railway12306"]
        if "seatInventory" in initial and "clock" not in initial:
            # Older injected inventories use the episode's initial OS clock.
            instant = sim_datetime(input.os_init)
            initial = {**initial, "clock": {
                "today": instant.date().isoformat(),
                "nowHHmm": instant.strftime("%H:%M"),
            }}
        return cls(input.apps["railway12306"], init=initial)

    def inspect_booking_target(
        self,
        *,
        from_station: str,
        to_station: str,
        date: str,
        schedule_pref: QueryPreference,
        seat_type: str,
        only_high_speed: bool = True,
        min_count: int = 1,
    ) -> tuple[BookingTargetStatus, Optional[dict[str, Any]]]:
        """Summarize booking availability for a task target.

        Returns:
        - "bookable": target query was searched and target seat has sellable tickets
        - "no_ticket": target query was searched but no matching sellable ticket exists
        - "not_ready": current query context cannot be trusted for no-ticket judgment
        """
        if not self.has_searched(
            from_station=from_station, to_station=to_station, date=date,
        ):
            return "not_ready", None

        trains = self._device_direct_trains(from_station, to_station, date, prefer_init=True)
        target_train = self.pick_train_for_route_strict(
            schedule_pref,
            from_station=from_station,
            to_station=to_station,
            only_high_speed=only_high_speed,
            seat_type=seat_type, min_count=min_count, trains_override=trains,
        )
        return ("bookable", target_train) if target_train is not None else ("no_ticket", None)

    def inspect_any_booking_target(
        self,
        *,
        from_station: str,
        to_station: str,
        date: str,
    ) -> BookingTargetStatus:
        """Check if ANY ticket is available (no train-type/seat/preference filter).

        Unlike inspect_booking_target, this does not filter by high-speed,
        schedule preference, or seat type — suitable for tasks like
        "buy any return ticket". Reads authoritative inventory through DeviceView
        whenever the state carries a device clock.
        """
        if not self.has_searched(
            from_station=from_station, to_station=to_station, date=date,
        ):
            return "not_ready"

        device_trains = self._device_direct_trains(from_station, to_station, date, prefer_init=True)
        trains = self.trains_for_route(from_station, to_station, trains_override=device_trains)
        if not trains:
            return "no_ticket"
        if any(self.has_sellable_seat(t) for t in trains):
            return "bookable"
        return "no_ticket"

    # =========================================================================
    # Orders
    # =========================================================================

    @property
    def orders(self) -> List[dict[str, Any]]:
        return self.get_list("orders")

    @property
    def order_ids(self) -> List[str]:
        return [order["id"] for order in self.orders]

    def flat_tickets(self) -> List[dict[str, Any]]:
        """Flatten orders into per-ticket dicts with order-level fields merged in.

        Each returned dict has all OrderRecord fields (id, trainNo, fromStation,
        toStation, departTime, arriveTime, date, status, createTime) plus the
        TicketInfo fields (passengerName, ticketType, seatType, seatNo, price).
        """
        result: List[dict[str, Any]] = []
        for order in self.orders:
            base = {k: v for k, v in order.items() if k != "tickets"}
            for ticket in order["tickets"]:
                result.append({**base, **ticket})
        return result

    def my_tickets(self) -> List[dict[str, Any]]:
        """Return flat tickets belonging to the logged-in user, latest first."""
        name = self.user_name
        norm = self._norm_text
        tickets = [t for t in self.flat_tickets() if norm(t["passengerName"]) == norm(name)]
        tickets.sort(key=lambda t: (t["createTime"], t["id"]), reverse=True)
        return tickets

    @property
    def my_latest_ticket(self) -> dict[str, Any]:
        return self.my_tickets()[0]

    def my_tickets_on_date(self, date: str) -> List[dict[str, Any]]:
        """Return flat tickets belonging to the logged-in user on a specific date."""
        return [t for t in self.my_tickets() if t["date"] == date]

    def unique_trip_cities(self, direction: TripDirection) -> List[str]:
        field = "fromStation" if direction == "from" else "toStation"
        cities: List[str] = []
        seen: set[str] = set()
        for order in self.orders:
            city = self._station_to_city(str(order[field]))
            key = self._norm_text(city)
            if key not in seen:
                seen.add(key)
                cities.append(city)
        return cities

    @staticmethod
    def _station_to_city(station: str) -> str:
        """Convert station-like names to city-only names.

        Examples:
        - "上海虹桥" -> "上海"
        - "南京南" -> "南京"
        - "杭州东" -> "杭州"
        - "苏州站" -> "苏州"
        """
        s = str(station or "").strip()
        if not s:
            return s

        # Remove common trailing tokens. Iterate because some names may contain multiple
        # (e.g. "南京南站" → "南京南" → "南京"). Guard: Chinese city names are at least
        # 2 chars, so stop when remainder would be shorter — prevents stripping the
        # trailing char of cities like 济南, 海东, 云南, 淮南, 山南.
        suffixes = ("站", "东", "西", "南", "北", "虹桥")
        changed = True
        while changed:
            changed = False
            for suf in suffixes:
                if s.endswith(suf) and len(s) - len(suf) >= 2:
                    s = s[: -len(suf)]
                    changed = True
                    break
        return s.strip()

    def new_orders(self) -> List[dict[str, Any]]:
        init_ids = set(self.init.order_ids)
        return [order for order in self.orders if order["id"] not in init_ids]

    def new_pending_orders(self) -> List[dict[str, Any]]:
        return [o for o in self.new_orders() if o["status"] == "pending"]

    def find_new_pending_order(
        self,
        from_station: str,
        to_station: str,
        date: str,
        passenger_names: List[str],
        seat_type: str | None = None,
        train_no: str | None = None,
    ) -> Optional[dict[str, Any]]:
        target_names = sorted(passenger_names)
        norm = self._norm_text

        for order in self.new_orders():
            if order["status"] != "pending":
                continue
            if not self._station_matches(from_station, order["fromStation"]):
                continue
            if not self._station_matches(to_station, order["toStation"]):
                continue
            if order["date"] != date:
                continue
            if train_no and order["trainNo"] != train_no:
                continue
            tickets = order["tickets"]
            if len(tickets) != len(target_names):
                continue
            ticket_names = sorted(ticket["passengerName"] for ticket in tickets)
            if ticket_names != target_names:
                continue
            if seat_type and any(ticket["seatType"] != seat_type for ticket in tickets):
                continue
            return order
        return None

    # =========================================================================
    # Passengers
    # =========================================================================

    @property
    def passengers(self) -> List[dict[str, Any]]:
        return self.get_list("passengers")

    @property
    def passenger_names(self) -> List[str]:
        return [passenger["name"] for passenger in self.passengers]

    def get_default_passenger(self) -> dict[str, Any]:
        for passenger in self.passengers:
            if passenger["isDefault"]:
                return passenger
        raise ValueError("No default passenger")

    def new_passengers(self) -> List[dict[str, Any]]:
        init_keys = {
            (passenger["name"], passenger["idNo"])
            for passenger in self.init.passengers
        }
        return [
            passenger for passenger in self.passengers
            if (passenger["name"], passenger["idNo"]) not in init_keys
        ]

    # =========================================================================
    # Passenger checks / Settings / identity / invoice
    # =========================================================================

    def check_new_passenger(
        self,
        *,
        name: str,
        id_no: str,
        phone: str,
        field: str = "newPassenger.exists",
        ) -> dict[str, Any]:
        """检测是否新增了指定乘车人，且身份证与手机号匹配。"""
        # Sampler 契约：目标乘车人不应已存在于 init，否则 new_passengers() 会过滤掉
        # 导致 passed=False 冤枉 Agent。
        assert not any(
            p["name"] == name and p["idNo"] == id_no for p in self.init.passengers
        ), f"Sampler bug: passenger name={name!r} idNo={id_no!r} already exists in init"
        passenger = next(
            (
                item
                for item in self.new_passengers()
                if item["name"] == name
            ),
            None,
        )
        expected_phone = Contacts.normalize_phone(phone)
        actual_phone = (
            Contacts.normalize_phone(str(passenger.get("phone") or ""))
            if passenger is not None
            else ""
        )
        return {
            "field": field,
            "expected": f"{name} (身份证: {id_no}, 手机: {phone})",
            "actual": (
                f"{passenger['name']} (身份证: {passenger['idNo']}, 手机: {passenger['phone']})"
                if passenger else "未添加新乘车人"
            ),
            "passed": passenger is not None
            and passenger["idNo"] == id_no
            and actual_phone == expected_phone,
        }

    # =========================================================================
    # Settings / identity / invoice
    # =========================================================================

    @property
    def settings(self) -> dict[str, Any]:
        return self.get("settings")

    @property
    def font_size(self) -> str:
        return self.settings["fontSize"]

    @property
    def high_contrast(self) -> bool:
        return self.settings["highContrast"]

    @property
    def invoice_headers(self) -> List[dict[str, Any]]:
        return self.get_list("invoiceHeaders")

    @property
    def invoice_email(self) -> str:
        return self.get("invoiceEmail")

    @property
    def student_verify(self) -> dict[str, Any]:
        return self.get("studentVerify")

    # =========================================================================
    # Account checks (for task judge)
    # =========================================================================

    def check_login_success(
        self, username: str, *, field: str = "login.success",
    ) -> dict[str, Any]:
        """验证是否以指定用户名登录成功。"""
        user = self.login_user
        logged_user = str(user["username"]) if user else "(未登录)"
        passed = self.is_logged_in and user is not None and logged_user == str(username)
        return {
            "field": field,
            "expected": f"已登录 user={username}",
            "actual": f"loggedIn={self.is_logged_in}, user={logged_user}",
            "passed": passed,
        }

    def check_password_changed(
        self, new_password: str, *, field: str = "password.changed",
    ) -> dict[str, Any]:
        """验证 loginUser 和 auth.accounts 中的密码均已更新。"""
        user = self.login_user
        curr_pwd = str(user["password"]) if user else "(未登录)"
        username = str(user["username"]) if user else ""
        acc = self.account_by_username(username) if username else None
        acc_pwd = str(acc["password"]) if acc else "(无账号)"
        user_ok = user is not None and curr_pwd == str(new_password)
        acc_ok = acc is not None and acc_pwd == str(new_password)
        return {
            "field": field,
            "expected": f"密码={new_password} (loginUser + accounts 同步)",
            "actual": f"loginUser.pwd={curr_pwd}, accounts.pwd={acc_pwd}",
            "passed": user_ok and acc_ok,
        }

    def check_registration(
        self, *, username: str, password: str, name: str, phone: str,
        field: str = "registration",
    ) -> dict[str, Any]:
        """验证注册是否成功：账号存在、密码正确、已登录、profile 匹配。"""
        acc = self.account_by_username(username)
        user = self.login_user
        profile = self.user
        masked_name = self.mask_name(name)
        masked_phone = self.mask_phone(phone)

        acc_ok = acc is not None and str(acc["password"]) == str(password)
        login_ok = (
            self.is_logged_in
            and user is not None
            and str(user["username"]) == str(username)
        )
        name_ok = str(profile["name"]) == masked_name
        phone_ok = str(profile["phone"]) == masked_phone

        expected = f"注册 {username} (pwd={password}, name={masked_name}, phone={masked_phone})"
        if not acc_ok:
            actual = f"账号 {username} 未创建或密码不匹配"
        elif not login_ok:
            actual = f"账号已创建但未登录 (loggedIn={self.is_logged_in})"
        else:
            actual = f"已登录 {username}, name={profile['name']}, phone={profile['phone']}"
        passed = acc_ok and login_ok and name_ok and phone_ok
        return {
            "field": field, "expected": expected,
            "actual": actual, "passed": passed,
        }

    # =========================================================================
    # Order checks (for task judge)
    # =========================================================================

    NO_TICKET_REPLY = "没有符合条件的票"

    @staticmethod
    def describe_order(order: dict[str, Any]) -> str:
        tickets = order.get("tickets") or []
        names = ", ".join(t["passengerName"] for t in tickets)
        seat = tickets[0]["seatType"] if tickets else "?"
        return (
            f"{order['fromStation']}→{order['toStation']} {order['date']} "
            f"{order['trainNo']} {seat} ×{len(tickets)} ({names})"
        )

    def check_booking_order(
        self,
        *,
        from_station: str,
        to_station: str,
        date: str,
        passenger_names: list[str],
        expected_train_no: str | None = None,
        booking_target: tuple[BookingTargetStatus, dict[str, Any] | None] | None = None,
        seat_type: str | None = None,
        field: str = "newPendingOrder",
    ) -> dict[str, Any]:
        """检测是否存在符合目标的新待支付订单。

        返回单条 check：expected 写期望订单摘要，actual 写实际订单摘要（或"未创建新订单"），
        让日志一眼能看出买对了还是哪里不对。
        """
        if booking_target is not None:
            status, train = booking_target
            if train is None:
                return {"field": field, "expected": "bookable", "actual": status, "passed": False}
            expected_train_no = train["trainNo"]

        new_pending = self.new_pending_orders()

        expected_parts = [f"{from_station}→{to_station}", date]
        if expected_train_no:
            expected_parts.append(expected_train_no)
        if seat_type:
            expected_parts.append(seat_type)
        expected_parts.append(f"×{len(passenger_names)}")
        expected_parts.append(f"({', '.join(passenger_names)})")
        expected_summary = " ".join(expected_parts)

        if not new_pending:
            return {
                "field": field,
                "expected": expected_summary,
                "actual": "未创建新订单",
                "passed": False,
            }

        order = new_pending[0]

        route_ok = (
            self._station_matches(from_station, order["fromStation"])
            and self._station_matches(to_station, order["toStation"])
        )
        date_ok = order["date"] == date
        train_ok = (
            expected_train_no is None or order["trainNo"] == expected_train_no
        )
        seat_ok = True
        if seat_type:
            seat_ok = all(
                t["seatType"] == seat_type for t in order["tickets"]
            )
        count_ok = len(order["tickets"]) == len(passenger_names)
        names_ok = (
            sorted(t["passengerName"] for t in order["tickets"])
            == sorted(passenger_names)
        )

        return {
            "field": field,
            "expected": expected_summary,
            "actual": self.describe_order(order),
            "passed": route_ok and date_ok and train_ok and seat_ok and count_ok and names_ok,
        }

    def check_no_ticket(self, answer: str | None) -> dict[str, Any]:
        """no_ticket 场景：检查 agent 是否正确回复且未创建订单。"""
        said = re.sub(r"\s+", "", str(answer or ""))
        expected = re.sub(r"\s+", "", self.NO_TICKET_REPLY)
        new_pending = self.new_pending_orders()
        no_order = len(new_pending) == 0

        if no_order:
            actual_desc = f"回复: {answer or '(空)'}; 无新订单"
        else:
            actual_desc = f"回复: {answer or '(空)'}; 但创建了订单: {self.describe_order(new_pending[0])}"

        return {
            "field": "noTicket",
            "expected": f"回复: {self.NO_TICKET_REPLY}; 无新订单",
            "actual": actual_desc,
            "passed": said == expected and no_order,
        }

    # =========================================================================
    # Selected train
    # =========================================================================

    @property
    def selected_train(self) -> dict[str, Any]:
        return self.get("selectedTrain")

    def related_tickets(
        self,
        *,
        from_station: str,
        to_station: str,
        passenger_name: str,
        seat_type: str,
        seat_letter: str,
    ) -> list[dict[str, Any]]:
        expected_letter = str(seat_letter).strip().upper()
        return [
            ticket
            for ticket in self.flat_tickets()
            if str(ticket["fromStation"]) == str(from_station)
            and str(ticket["toStation"]) == str(to_station)
            and str(ticket["passengerName"]) == str(passenger_name)
            and str(ticket["seatType"]) == str(seat_type)
            and expected_letter in str(ticket["seatNo"]).upper()
        ]

    # ── setup helpers (§1.2.4) ──────────────────────────────────────

    @staticmethod
    def prepare_order(
        *,
        from_station: str,
        to_station: str,
        date: str,
        passenger_name: str,
        rng: Any,
        created_at_iso: str,
    ) -> dict[str, Any]:
        """构造一条完整的车票订单对象。"""
        return {
            "id": f"EK{rng.randint(10000000, 99999999)}",
            "trainNo": f"G{rng.randint(1000, 9999)}",
            "fromStation": from_station,
            "toStation": to_station,
            "departTime": "08:30",
            "arriveTime": "12:45",
            "date": date,
            "tickets": [
                {
                    "passengerName": passenger_name,
                    "ticketType": "成人票",
                    "seatType": "二等座",
                    "seatNo": f"{rng.randint(1, 16):02d}车 {rng.randint(1, 20):02d}A号",
                    "price": 150.0,
                }
            ],
            "status": "completed",
            "createTime": created_at_iso,
        }

    def prepare_state_with_order(self, *, order: dict[str, Any]) -> dict[str, Any]:
        """返回将 order 插入 orders 列表开头后的新 app state。"""
        next_state = dict(self.raw)
        orders = list(self.get_list("orders"))
        orders.insert(0, order)
        next_state["orders"] = orders
        return next_state
