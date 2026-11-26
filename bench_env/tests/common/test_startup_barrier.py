"""Offline tests for event-driven startup barriers and safe BaseTask.setup() ordering."""

from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from bench_env.env.base import Observation
from bench_env.env.mobile_gym import MobileGymEnv
from bench_env.env.stopwatch import StopWatch
from bench_env.task.base import BaseTask


def _load_explore_nav_graph():
    script_path = Path(__file__).resolve().parents[3] / "scripts" / "explore_nav_graph.py"
    spec = importlib.util.spec_from_file_location("explore_nav_graph", script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _TracingMockEnv:
    """Mock environment recording exact startup phase calls and live state mutations."""

    supports_state_injection = True

    def __init__(self, initial_apps: dict[str, dict[str, Any]] | None = None):
        self.events: list[str] = []
        self.mounted_with_state: list[tuple[str, dict[str, Any]]] = []
        self.stopwatch = StopWatch()
        self.sim_boot_time = 1793367062000
        self.random_seed: int | None = None
        self.state: dict[str, Any] = {
            "os": {"settings": {"global": {"wifiEnabled": True}}},
            "apps": initial_apps or {
                "ebay": {"products": {"1": {"price": 93.03}}, "settings": {"themeId": "light"}},
                "wechat": {"contacts": [{"name": "Alice"}]},
            },
        }

    def begin_episode(self, task_id: str, *, sim_time=None) -> None:
        self.events.append(f"begin_episode:{task_id}")

    async def reset(self, app_ids: list[str] | None = None) -> None:
        self.events.append(f"reset:{app_ids}")

    async def apply_random_seed(self, task_id: str, *, seed=None) -> int:
        self.random_seed = 123456
        self.events.append(f"apply_random_seed:{task_id}")
        return self.random_seed

    async def get_state(self, *, required_apps: list[str] | None = None) -> dict[str, Any]:
        self.events.append(f"get_state:{required_apps}")
        import copy
        return copy.deepcopy(self.state)

    async def set_state(self, patch: dict[str, Any], *, deep: bool = True, reload: bool = False) -> None:
        self.events.append("set_state")
        for app_id, app_patch in (patch.get("apps") or {}).items():
            self.state.setdefault("apps", {}).setdefault(app_id, {}).update(app_patch)
        for os_k, os_v in (patch.get("os") or {}).items():
            self.state.setdefault("os", {})[os_k] = os_v

    async def wait_idle(self, *, quiet_ms: int = 50, timeout_ms: int = 3000) -> None:
        self.events.append("wait_idle")

    async def open_app(self, app_name: str, timeout_ms: int = 8000, wait_stable: bool = False) -> None:
        import copy
        self.events.append(f"open_app:{app_name}:wait_stable={wait_stable}")
        self.mounted_with_state.append((app_name, copy.deepcopy(self.state)))

    async def warm_apps(self, app_ids: list[str], settle_ms: int = 300) -> None:
        import copy
        self.events.append(f"warm_apps:{app_ids}")
        for app_id in app_ids:
            self.mounted_with_state.append((app_id, copy.deepcopy(self.state)))

    async def get_observation(self) -> Observation:
        import copy
        self.events.append("get_observation")
        return Observation(route={"app": "ebay", "path": "/"}, state=copy.deepcopy(self.state), step_idx=0)


class _SingleAppInjectTask(BaseTask):
    templates = ["买 {theme} 主题商品"]
    apps = ["ebay"]
    parameters = {
        "theme": {"type": "enum", "values": ["dark"], "default": "dark"},
    }

    async def _prepare(self, env: Any) -> None:
        env.events.append("_prepare")
        await env.set_state({"apps": {"ebay": {"products": {"1": {"price": 0.01}}}}})

    async def _post_sample(self, env: Any) -> None:
        env.events.append("_post_sample")
        await env.set_state({"apps": {"ebay": {"settings": {"themeId": self.p.theme}}}})

    def check_goals(self, input):
        return [{"field": "ok", "expected": True, "actual": True, "passed": True}]


class _MultiAppInjectTask(BaseTask):
    templates = ["跨应用操作 {contact}"]
    apps = ["ebay", "wechat"]
    parameters = {
        "contact": {"type": "string", "source": "apps.wechat.contacts[name]", "default": "Fallback"},
    }

    async def _prepare(self, env: Any) -> None:
        env.events.append("_prepare")
        await env.set_state({"apps": {"wechat": {"contacts": [{"name": "SeededBob"}]}}})

    async def _post_sample(self, env: Any) -> None:
        env.events.append("_post_sample")
        await env.set_state({"apps": {"ebay": {"selectedContact": self.p.contact}}})

    def check_goals(self, input):
        return [{"field": "ok", "expected": True, "actual": True, "passed": True}]


# ==================== Task 2: Safe Startup Order ====================


@pytest.mark.asyncio
async def test_single_app_setup_runs_prepare_sample_post_sample_before_open_app():
    env = _TracingMockEnv()
    task = _SingleAppInjectTask(_seed=42)
    task._suite = "ebay"

    obs = await task.setup(env)

    assert env.events == [
        "begin_episode:ebay._SingleAppInjectTask",
        "reset:['ebay']",
        "apply_random_seed:ebay._SingleAppInjectTask",
        "_prepare",
        "set_state",
        "get_state:['ebay']",
        "_post_sample",
        "set_state",
        "wait_idle",
        "open_app:ebay:wait_stable=True",
        "get_observation",
    ]
    # App mounted ONCE, directly against the final prepared + post-sampled state.
    assert len(env.mounted_with_state) == 1
    mounted_app, mounted_state = env.mounted_with_state[0]
    assert mounted_app == "ebay"
    assert mounted_state["apps"]["ebay"]["products"]["1"]["price"] == 0.01
    assert mounted_state["apps"]["ebay"]["settings"]["themeId"] == "dark"
    assert obs.state["apps"]["ebay"]["products"]["1"]["price"] == 0.01


@pytest.mark.asyncio
async def test_multi_app_setup_runs_prepare_sample_post_sample_before_warm_apps():
    env = _TracingMockEnv()
    task = _MultiAppInjectTask(_seed=7)
    task._suite = "crossapp"

    await task.setup(env)

    assert env.events == [
        "begin_episode:crossapp._MultiAppInjectTask",
        "reset:['ebay', 'wechat']",
        "apply_random_seed:crossapp._MultiAppInjectTask",
        "_prepare",
        "set_state",
        "get_state:['ebay', 'wechat']",
        "_post_sample",
        "set_state",
        "wait_idle",
        "warm_apps:['ebay', 'wechat']",
        "get_observation",
    ]
    assert task.params["contact"] == "SeededBob"
    assert [app for app, _ in env.mounted_with_state] == ["ebay", "wechat"]
    assert env.mounted_with_state[0][1]["apps"]["ebay"]["selectedContact"] == "SeededBob"


@pytest.mark.asyncio
async def test_setup_warm_false_skips_app_mounting():
    env = _TracingMockEnv()
    task = _SingleAppInjectTask(_seed=1)
    task._suite = "ebay"

    await task.setup(env, warm=False)

    assert not any(e.startswith(("open_app:", "warm_apps:")) for e in env.events)
    assert env.events[-2:] == ["wait_idle", "get_observation"]


@pytest.mark.asyncio
async def test_setup_real_device_skips_state_dependent_but_still_opens_after_prepare():
    env = _TracingMockEnv()
    env.supports_state_injection = False
    task = _SingleAppInjectTask(_seed=1)
    task._suite = "ebay"

    await task.setup(env)

    assert "_prepare" in env.events
    assert "_post_sample" not in env.events
    assert env.events.index("_prepare") < env.events.index("open_app:ebay:wait_stable=True")
    assert env.events[-1] == "get_observation"


# ==================== Task 1: Event Barriers Replacing Fixed 300ms Sleeps ====================


@pytest.mark.asyncio
async def test_open_app_wait_stable_uses_paint_idle_barrier_without_fixed_sleep(monkeypatch):
    env = MobileGymEnv(url="http://localhost", verbose=False)
    eval_calls: list[tuple[str, Any]] = []
    sleep_calls: list[float] = []

    async def fake_open_app(app_name: str, timeout_ms: int = 8000):
        eval_calls.append(("open", app_name))

    async def fake_evaluate(script: str, arg: Any = None):
        eval_calls.append((script, arg))
        return {"usedBarrier": True, "idle": {"idle": True, "waitedMs": 14}}

    async def fake_sleep(secs: float):
        sleep_calls.append(secs)

    monkeypatch.setattr(env, "_open_app", fake_open_app)
    monkeypatch.setattr(
        env,
        "_page",
        SimpleNamespace(
            wait_for_load_state=AsyncMock(),
            evaluate=fake_evaluate,
        ),
    )
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    await env.open_app("wechat", wait_stable=True)

    assert sleep_calls == [], "fixed sleep must not run when __SIM__.waitForIdle barrier is available"
    barrier_script, barrier_arg = eval_calls[-1]
    assert "waitForIdle" in barrier_script
    assert "requestAnimationFrame" in barrier_script
    assert "whenIdle" in barrier_script
    assert barrier_arg["quietMs"] == 50
    assert env.last_idle == {"idle": True, "waitedMs": 14}


@pytest.mark.asyncio
async def test_open_app_wait_stable_falls_back_to_short_sleep_only_when_barrier_missing(monkeypatch):
    env = MobileGymEnv(url="http://localhost", verbose=False)
    sleep_calls: list[float] = []

    monkeypatch.setattr(env, "_open_app", AsyncMock())
    monkeypatch.setattr(
        env,
        "_page",
        SimpleNamespace(
            wait_for_load_state=AsyncMock(),
            evaluate=AsyncMock(return_value={"usedBarrier": False, "idle": None}),
        ),
    )
    monkeypatch.setattr(asyncio, "sleep", lambda s: sleep_calls.append(s) or asyncio.sleep(0))

    async def record_sleep(secs: float):
        sleep_calls.append(secs)

    monkeypatch.setattr(asyncio, "sleep", record_sleep)

    await env.open_app("wechat", wait_stable=True)

    assert len(sleep_calls) == 1
    assert 0 < sleep_calls[0] <= 0.2


@pytest.mark.asyncio
async def test_warm_apps_and_go_home_use_event_barrier_without_300ms_sleep(monkeypatch):
    env = MobileGymEnv(url="http://localhost", verbose=False)
    seen_scripts: list[str] = []
    sleep_calls: list[float] = []

    async def fake_evaluate(script: str, arg: Any = None):
        seen_scripts.append(script)
        return {"usedBarrier": True, "idle": {"idle": True, "waitedMs": 10}}

    async def record_sleep(secs: float):
        sleep_calls.append(secs)

    monkeypatch.setattr(env, "_page", SimpleNamespace(evaluate=fake_evaluate))
    monkeypatch.setattr(env, "_home", AsyncMock())
    monkeypatch.setattr(asyncio, "sleep", record_sleep)

    await env.warm_apps(["wechat", "alipay"])
    await env.go_home()

    assert sleep_calls == []
    assert len(seen_scripts) == 2
    for script in seen_scripts:
        assert "waitForIdle" in script
        assert "requestAnimationFrame" in script
        assert "whenIdle" in script


@pytest.mark.asyncio
async def test_warm_apps_falls_back_when_barrier_unavailable(monkeypatch):
    env = MobileGymEnv(url="http://localhost", verbose=False)
    sleep_calls: list[float] = []

    async def record_sleep(secs: float):
        sleep_calls.append(secs)

    monkeypatch.setattr(
        env,
        "_page",
        SimpleNamespace(evaluate=AsyncMock(return_value={"usedBarrier": False})),
    )
    monkeypatch.setattr(asyncio, "sleep", record_sleep)

    await env.warm_apps(["wechat", "alipay"], settle_ms=200)

    assert sleep_calls == [0.2]


@pytest.mark.asyncio
async def test_settle_idle_mode_uses_barrier_and_never_sleeps_when_idle_succeeds(monkeypatch):
    env = MobileGymEnv(url="http://localhost", settle="idle", delay_after_action=0.5, verbose=False)
    sleep_calls: list[float] = []

    async def record_sleep(secs: float):
        sleep_calls.append(secs)

    monkeypatch.setattr(
        env,
        "_page",
        SimpleNamespace(
            evaluate=AsyncMock(return_value={"usedBarrier": True, "idle": {"idle": True, "waitedMs": 22}})
        ),
    )
    monkeypatch.setattr(asyncio, "sleep", record_sleep)

    await env._settle()

    assert sleep_calls == []
    assert env.last_idle == {"idle": True, "waitedMs": 22}


@pytest.mark.asyncio
async def test_wait_idle_respects_timeout_bound_and_cannot_hang(monkeypatch):
    env = MobileGymEnv(url="http://localhost", verbose=False)

    async def hung_evaluate(script: str, arg: Any = None):
        await asyncio.sleep(60)

    monkeypatch.setattr(env, "_page", SimpleNamespace(evaluate=hung_evaluate))
    # Tighten outer wait_for deadline directly via _evaluate to verify bounded behavior quickly
    with pytest.raises(TimeoutError, match="wait_idle"):
        await env._evaluate("() => new Promise(() => {})", timeout_s=0.05, what="wait_idle")


@pytest.mark.asyncio
async def test_explore_nav_graph_settle_and_fresh_use_event_barriers():
    mod = _load_explore_nav_graph()
    events: list[tuple[str, Any]] = []

    class _MockPage:
        async def evaluate(self, script: str, arg: Any = None):
            events.append(("eval", script, arg))
            if "waitForIdle" in script:
                return True
            return None

        async def wait_for_timeout(self, ms: int):
            events.append(("timeout", ms, None))

        async def goto(self, url: str):
            events.append(("goto", url, None))

        async def wait_for_function(self, expr: str, timeout: int = 0):
            events.append(("wait_fn", expr, timeout))

    page = _MockPage()
    device = mod.Device(page, "http://localhost:3000/", "wechat", {"seed": {"apps": {"wechat": {"x": 1}}}}, None, 300)

    await device.fresh()

    # No fixed 300ms or 800ms timeout calls when waitForIdle barrier is available
    timeout_calls = [e for e in events if e[0] == "timeout"]
    assert timeout_calls == []
    # Seed state must be applied BEFORE openApp('wechat')
    eval_scripts = [e[1] for e in events if e[0] == "eval"]
    seed_idx = next(i for i, s in enumerate(eval_scripts) if "__SIM__.setState" in s)
    open_idx = next(i for i, s in enumerate(eval_scripts) if "openApp('wechat')" in s)
    wait_data_idx = next(i for i, s in enumerate(eval_scripts) if "waitForData" in s)
    assert wait_data_idx < seed_idx < open_idx
    assert any("requestAnimationFrame" in s and "waitForIdle" in s for s in eval_scripts)


@pytest.mark.asyncio
async def test_explore_nav_graph_settle_falls_back_when_wait_for_idle_missing():
    mod = _load_explore_nav_graph()
    timeouts: list[int] = []

    class _LegacyPage:
        async def evaluate(self, script: str, arg: Any = None):
            return False

        async def wait_for_timeout(self, ms: int):
            timeouts.append(ms)

    device = mod.Device(_LegacyPage(), "http://localhost:3000/", "wechat", {"seed": None}, None, 250)
    await device.settle()

    assert timeouts == [250]
