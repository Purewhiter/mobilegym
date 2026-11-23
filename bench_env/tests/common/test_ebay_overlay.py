from __future__ import annotations

from bench_env.env import device_view
from bench_env.task.ebay.app import Ebay, PRODUCTS, resolve_products


def test_ebay_resolve_products_applies_session_overlay_offline(monkeypatch):
    monkeypatch.setattr(device_view, "is_configured", lambda: False)
    target = next(p for p in PRODUCTS if "耳机" in p.title or p.typeLabel == "耳机")
    state = {
        "products": {
            target.id: {"price": 0.01, "shipping": 0.0, "freeShipping": True},
        }
    }

    ebay = Ebay(state)
    cheapest = ebay.cheapest_product(query=target.title)
    assert cheapest.id == target.id
    assert cheapest.total_cost == 0.01


def test_ebay_resolve_products_uses_device_view_when_configured(monkeypatch):
    monkeypatch.setattr(device_view, "is_configured", lambda: True)
    seen = {}

    def fake_query(self, name, args=None):
        seen["app_id"] = self.app_id
        seen["name"] = name
        seen["args"] = args
        return {
            "products": [
                {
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
            ]
        }

    monkeypatch.setattr(device_view.DeviceView, "query", fake_query)
    items = resolve_products({"products": {"1": {"price": 1.25}}})
    assert seen["app_id"] == "ebay"
    assert seen["name"] == "search"
    assert len(items) == 1
    assert items[0].id == "custom_1"
    assert items[0].total_cost == 1.25
