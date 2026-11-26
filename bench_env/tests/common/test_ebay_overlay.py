from __future__ import annotations

from bench_env.env import device_view
from bench_env.task.ebay.app import (
    Ebay,
    expect_count,
    expect_top,
    filter_products,
    resolve_products,
    sort_products,
)


def test_ebay_resolve_products_and_search_apply_session_overlay():
    """Real DeviceView query applies per-session product patches and tombstones."""
    base_top = expect_top(query="耳机", sort_id="priceLow", n=2)
    target = base_top[1]
    hidden = base_top[0]
    state = {
        "products": {
            target.id: {"price": 0.01, "shipping": 0.0, "freeShipping": True},
            hidden.id: None,
        }
    }

    ebay = Ebay(state)
    cheapest = ebay.cheapest_product(query="耳机")
    assert cheapest.id == target.id
    assert cheapest.total_cost == 0.01

    viewed = resolve_products(state)
    viewed_ids = {p.id for p in viewed}
    assert target.id in viewed_ids
    assert hidden.id not in viewed_ids

    top_from_viewed = expect_top(query="耳机", sort_id="priceLow", n=1, products=viewed)[0]
    assert top_from_viewed.id == target.id
    assert top_from_viewed.total_cost == 0.01


def test_ebay_filter_sort_and_count_delegate_to_device_view(monkeypatch):
    seen: list[tuple[str, str, dict]] = []
    sample_item = {
        "id": "custom_1",
        "title": "Override 耳机",
        "categoryId": "electronics",
        "categoryLabel": "电子产品",
        "typeId": "headphone",
        "typeLabel": "耳机",
        "brand": "Sony",
        "condition": "全新",
        "price": 1.25,
        "originalPrice": None,
        "shipping": 0.0,
        "freeShipping": True,
        "buyingFormat": "buyItNow",
        "dateListed": 1,
        "endingSoon": 1,
        "distanceKm": 10,
        "location": "欧洲",
        "sales": None,
        "isSponsored": False,
        "image": "",
    }

    def fake_query(self, name, args=None):
        seen.append((self.app_id, name, dict(args or {})))
        if name == "viewProducts":
            return [sample_item]
        if name == "search":
            limit = args.get("limit") if isinstance(args, dict) else None
            products = [] if limit == 0 else [sample_item]
            return {"products": products, "total": 1}
        raise AssertionError(f"unexpected query: {name}")

    monkeypatch.setattr(device_view.DeviceView, "query", fake_query)

    items = resolve_products({"products": {"1": {"price": 1.25}}})
    assert len(items) == 1
    assert items[0].id == "custom_1"
    assert items[0].total_cost == 1.25

    filtered = filter_products(query="耳机", brand="Sony", location="欧洲", condition="全新", products=items)
    assert [p.id for p in filtered] == ["custom_1"]

    sorted_items = sort_products(items, "priceLow")
    assert [p.id for p in sorted_items] == ["custom_1"]

    count = expect_count(query="耳机", brand="Sony", products=items)
    assert count == 1

    assert [name for _, name, _ in seen] == ["viewProducts", "search", "search", "search"]
    assert all(app_id == "ebay" for app_id, _, _ in seen)
    assert seen[-1][2]["limit"] == 0
