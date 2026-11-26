"""eBay offline task and DeviceView accessor tests."""

from __future__ import annotations

import copy
import json
import random
from pathlib import Path
from typing import Any

from bench_env.task.ebay import tasks as _tasks_module
from bench_env.task.ebay.app import (
    Ebay,
    expect_count,
    expect_top,
    filter_products,
)
from bench_env.tests.conftest import make_judge_input


def _load_defaults() -> dict[str, Any]:
    path = Path(__file__).resolve().parents[3] / "apps" / "Ebay" / "data" / "defaults.json"
    return json.loads(path.read_text(encoding="utf-8"))


BASE_STATE = _load_defaults()
TEST_OS_STATE = {"time": {"timestamp": 1742025600000}}
DEFAULT_ROUTE = {"app": "ebay", "path": "/"}


def _make_input(
    init_state: dict[str, Any],
    curr_state: dict[str, Any],
    *,
    answer: Any = None,
):
    return make_judge_input(
        {"apps": {"ebay": init_state}, "os": TEST_OS_STATE},
        {"apps": {"ebay": curr_state}, "os": TEST_OS_STATE},
        route=DEFAULT_ROUTE,
        answer=answer,
    )


def _with_search_snapshot(
    state: dict[str, Any],
    *,
    query: str,
    sort_option: str = "bestMatch",
    brand: str | None = None,
    location: str | None = None,
    condition: str | None = None,
    price_min: str = "",
    price_max: str = "",
    results_count: int = 1,
    first_total_cents: int | None = None,
) -> dict[str, Any]:
    next_state = copy.deepcopy(state)
    snap = {
        "id": str(len(next_state["search"]["history"]) + 1),
        "query": query,
        "sortOption": sort_option,
        "buyingFormat": "all",
        "categoryId": None,
        "brand": brand,
        "location": location,
        "freeShippingOnly": False,
        "conditions": [condition] if condition else [],
        "priceMin": price_min,
        "priceMax": price_max,
        "resultsCount": results_count,
        "firstTitle": None,
        "firstTotalCents": first_total_cents,
    }
    next_state["search"]["current"] = {k: v for k, v in snap.items() if k != "id"}
    next_state["search"]["history"].append(snap)
    return next_state


def test_ebay_samplers_use_device_view_and_return_valid_cases():
    env_state = {"apps": {"ebay": copy.deepcopy(BASE_STATE)}, "os": TEST_OS_STATE}
    rng = random.Random(42)

    case = Ebay.sample_brand_location_case(env_state, rng)
    assert expect_count(
        query=case["query"],
        brand=case["brand"],
        location=case["location"],
        condition=case["condition"],
    ) > 0

    range_case = Ebay.sample_range_case(env_state, rng)
    assert expect_count(
        query=range_case["query"],
        brand=range_case["brand"],
        location=range_case["location"],
        condition=range_case["condition"],
        min_total=float(range_case["price_min"]),
        max_total=float(range_case["price_max"]),
    ) > 0

    groups = Ebay.sample_compare_counts_groups(env_state, rng)
    assert expect_count(
        query=groups["query1"],
        brand=groups["brand1"],
        location=groups["location1"],
        condition=groups["condition1"],
        min_total=float(groups["price_min1"]),
        max_total=float(groups["price_max1"]),
    ) > 0
    assert expect_count(
        query=groups["query2"],
        brand=groups["brand2"],
        location=groups["location2"],
        condition=groups["condition2"],
        min_total=float(groups["price_min2"]),
        max_total=float(groups["price_max2"]),
    ) > 0


def test_ebay_search_and_compare_tasks_offline():
    top_fan = expect_top(query="电风扇", sort_id="bestMatch", n=1)[0]
    curr = _with_search_snapshot(BASE_STATE, query="电风扇")
    task = _tasks_module.SearchFirstResult(query="电风扇", metric="title")
    res = task.evaluate(_make_input(copy.deepcopy(BASE_STATE), curr, answer=top_fan.title))
    assert res.passed, res.issues

    count_task = _tasks_module.CountSonyHeadphonesEurope(
        query="耳机", brand="Sony", location="欧洲", condition="全新",
    )
    cnt = expect_count(query="耳机", brand="Sony", location="欧洲", condition="全新")
    curr_cnt = _with_search_snapshot(
        BASE_STATE, query="耳机", brand="Sony", location="欧洲", condition="全新", results_count=cnt,
    )
    assert count_task.evaluate(_make_input(copy.deepcopy(BASE_STATE), curr_cnt, answer=f"有 {cnt} 个")).passed

    cheapest_task = _tasks_module.FindCheapestProduct(
        query="吸尘器", brand="Dyson", location="亚洲", condition="全新",
    )
    cheapest = Ebay(BASE_STATE).cheapest_product(
        query="吸尘器", brand="Dyson", location="亚洲", condition="全新",
    )
    curr_cheap = _with_search_snapshot(
        BASE_STATE, query="吸尘器", brand="Dyson", location="亚洲", condition="全新",
    )
    res_cheap = cheapest_task.evaluate(
        _make_input(
            copy.deepcopy(BASE_STATE),
            curr_cheap,
            answer={"title": cheapest.title, "price": round(cheapest.total_cost, 2)},
        )
    )
    assert res_cheap.passed, res_cheap.issues

    # Also verify location continent expansion works identically via server query.
    asia_fans = filter_products(query="电风扇", location="亚洲")
    assert asia_fans
    assert all(p.location in {"中国", "日本", "韩国", "印度", "亚洲"} for p in asia_fans)
