from __future__ import annotations

import importlib.util
import ipaddress
import logging
import sys
import time
import types
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest
from starlette.testclient import TestClient

from bench_env.env.mobile_gym import MobileGymEnv
from bench_env.task.bilibili.app import Bilibili

_REPO_ROOT = Path(__file__).resolve().parents[3]


def _load_module(name: str, rel_path: str):
    path = _REPO_ROOT / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


# ── MobileGymEnv.set_browser_log_dir ────────────────────────────────────────


@pytest.mark.asyncio
async def test_set_browser_log_dir_reuses_handler_without_truncation_or_fd_leak(tmp_path: Path) -> None:
    env = MobileGymEnv(url="http://127.0.0.1:4182", worker_id=97, verbose=False)
    log_dir = tmp_path / "run1" / "browser_logs"
    try:
        env.set_browser_log_dir(log_dir)
        assert env._browser_logger is not None
        assert len(env._browser_logger.handlers) == 1
        first_handler = env._browser_logger.handlers[0]
        assert isinstance(first_handler, logging.FileHandler)

        env.set_current_task("task.One_t0")

        # Repeated calls across episodes in the same run_dir must reuse the same handler
        # and preserve prior lines instead of leaking FDs or truncating the file.
        for i in range(1, 5):
            env.set_browser_log_dir(log_dir)
            assert len(env._browser_logger.handlers) == 1
            assert env._browser_logger.handlers[0] is first_handler
            env.set_current_task(f"task.One_t{i}")

        first_handler.flush()
        log_text = (log_dir / "browser_W97.log").read_text(encoding="utf-8")
        for i in range(5):
            assert f"===== TASK: task.One_t{i} =====" in log_text
    finally:
        await env.close()

    assert first_handler.stream is None
    assert logging.getLogger("bench_env.browser.W97").handlers == []


@pytest.mark.asyncio
async def test_set_browser_log_dir_rotates_and_closes_previous_handlers(tmp_path: Path) -> None:
    env = MobileGymEnv(url="http://127.0.0.1:4182", worker_id=98, verbose=False)
    dir1 = tmp_path / "step0" / "browser_logs"
    dir2 = tmp_path / "step1" / "browser_logs"
    try:
        env.set_browser_log_dir(dir1)
        h1 = env._browser_log_handler
        assert h1 is not None and h1.stream is not None

        # Switching directory closes and removes the old FileHandler.
        env.set_browser_log_dir(dir2)
        h2 = env._browser_log_handler
        assert h2 is not None and h2 is not h1
        assert h1.stream is None
        assert logging.getLogger("bench_env.browser.W98").handlers == [h2]

        # Switching prefix detaches and closes the previous logger's handler.
        env.set_browser_log_dir(dir2, filename_prefix="p1_")
        h3 = env._browser_log_handler
        assert h3 is not None and h3 is not h2
        assert h2.stream is None
        assert logging.getLogger("bench_env.browser.W98").handlers == []
        assert logging.getLogger("bench_env.browser.p1_W98").handlers == [h3]
    finally:
        await env.close()

    assert h3.stream is None
    assert logging.getLogger("bench_env.browser.p1_W98").handlers == []


def test_qqmusic_removed_from_app_name_map() -> None:
    assert "qqmusic" not in set(MobileGymEnv.APP_NAME_MAP.values())
    assert "QQ音乐" not in MobileGymEnv.APP_NAME_MAP


# ── scripts/server/api_gateway.py SSRF & response cap ───────────────────────


@pytest.fixture
def api_gateway_mod(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("API_GATEWAY_ALLOW_PRIVATE", raising=False)
    monkeypatch.delenv("API_GATEWAY_ALLOW_HOSTS", raising=False)
    monkeypatch.delenv("VITE_GW_ALLOW_HOSTS", raising=False)
    monkeypatch.delenv("API_GATEWAY_MAX_RESPONSE_BYTES", raising=False)
    mod = _load_module("_test_api_gateway", "scripts/server/api_gateway.py")
    mod._proxy_404_cache.clear()
    mod._cookie_jars.clear()
    mod._client = None
    yield mod
    sys.modules.pop("_test_api_gateway", None)


@pytest.mark.parametrize(
    "bad_url,expected_status",
    [
        ("file:///etc/passwd", 400),
        ("ftp://example.com/file", 400),
        ("http://localhost:4181/secret", 403),
        ("http://127.0.0.1:4181/secret", 403),
        ("http://[::1]:4181/secret", 403),
        ("http://[::ffff:127.0.0.1]/secret", 403),
        ("http://169.254.169.254/latest/meta-data/", 403),
        ("http://10.0.0.1/internal", 403),
        ("http://192.168.1.1/admin", 403),
        ("http://service.internal/health", 403),
    ],
)
def test_api_gateway_rejects_ssrf_and_bad_schemes(
    api_gateway_mod, bad_url: str, expected_status: int
) -> None:
    with TestClient(api_gateway_mod.app) as client:
        r_proxy = client.get("/api/gw/proxy", params={"url": bad_url})
        assert r_proxy.status_code == expected_status

        r_fetch = client.post("/api/gw/fetch", json={"url": bad_url})
        assert r_fetch.status_code == expected_status


def test_api_gateway_rejects_dns_resolving_to_private_ip(
    api_gateway_mod, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fake_resolve(_host: str, _port: int):
        return [ipaddress.ip_address("10.1.2.3")]

    monkeypatch.setattr(api_gateway_mod, "_resolve_host_ips", fake_resolve)
    with TestClient(api_gateway_mod.app) as client:
        resp = client.get("/api/gw/proxy", params={"url": "https://rebind.example.com/data"})
        assert resp.status_code == 403


def test_api_gateway_rejects_redirect_to_private_ip_and_enforces_size_cap(
    api_gateway_mod, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fake_resolve(host: str, _port: int):
        assert host == "public.example.com"
        return [ipaddress.ip_address("93.184.216.34")]

    monkeypatch.setattr(api_gateway_mod, "_resolve_host_ips", fake_resolve)
    monkeypatch.setenv("API_GATEWAY_MAX_RESPONSE_BYTES", "16")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/redirect-meta":
            return httpx.Response(302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
        if request.url.path == "/big-header":
            return httpx.Response(200, content=b"x" * 64, headers={"Content-Length": "64"})
        if request.url.path == "/big-stream":
            return httpx.Response(200, content=b"y" * 32)
        return httpx.Response(200, content=b"hello", headers={"Content-Type": "text/plain"})

    transport = httpx.MockTransport(handler)
    mock_client = httpx.AsyncClient(transport=transport, follow_redirects=False)

    async def fake_get_client():
        return mock_client

    monkeypatch.setattr(api_gateway_mod, "get_client", fake_get_client)

    with TestClient(api_gateway_mod.app) as client:
        assert client.get("/api/gw/proxy", params={"url": "https://public.example.com/ok"}).content == b"hello"
        assert client.get("/api/gw/proxy", params={"url": "https://public.example.com/redirect-meta"}).status_code == 403
        assert client.get("/api/gw/proxy", params={"url": "https://public.example.com/big-header"}).status_code == 413
        assert client.get("/api/gw/proxy", params={"url": "https://public.example.com/big-stream"}).status_code == 413

        monkeypatch.setenv("API_GATEWAY_ALLOW_HOSTS", "allowed.example.com")
        assert client.get("/api/gw/proxy", params={"url": "https://public.example.com/ok"}).status_code == 403

        monkeypatch.delenv("API_GATEWAY_ALLOW_HOSTS", raising=False)
        monkeypatch.setenv("API_GATEWAY_ALLOW_PRIVATE", "1")
        resp = client.get("/api/gw/proxy", params={"url": "http://127.0.0.1:9999/ok"})
        assert resp.status_code == 200 and resp.content == b"hello"


# ── Bilibili timezone independence ──────────────────────────────────────────


def test_bilibili_author_videos_in_year_month_uses_shanghai_tz(monkeypatch: pytest.MonkeyPatch) -> None:
    # 2024-03-31 16:30:00 UTC == 2024-04-01 00:30:00 Asia/Shanghai
    boundary_ts = 1711902600
    fake_videos = [{"id": "BV1boundary", "author": "测试UP", "date": boundary_ts, "plays": 100}]
    monkeypatch.setattr(Bilibili, "videos_by_author", classmethod(lambda cls, _name: fake_videos))

    old_tz = getattr(time, "tzset", None)
    monkeypatch.setenv("TZ", "UTC")
    if old_tz is not None:
        time.tzset()
    try:
        assert [v["id"] for v in Bilibili.author_videos_in_year_month("测试UP", 2024, 4)] == ["BV1boundary"]
        assert Bilibili.author_videos_in_year_month("测试UP", 2024, 3) == []
    finally:
        monkeypatch.delenv("TZ", raising=False)
        if old_tz is not None:
            time.tzset()


# ── mobilegym-rl mobilegym_flow alignment ───────────────────────────────────


def test_mobilegym_flow_defaults_max_steps_and_log_dir_dedup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # Stub rllm so this unit test runs in offline environments without rllm installed.
    rllm_mod = types.ModuleType("rllm")
    rllm_mod.rollout = lambda **_kw: (lambda fn: fn)  # type: ignore[attr-defined]
    rllm_data = types.ModuleType("rllm.data")
    rllm_data.Dataset = object  # type: ignore[attr-defined]
    rllm_exp = types.ModuleType("rllm.experimental")
    rllm_exp_eval = types.ModuleType("rllm.experimental.eval")
    rllm_exp_eval_types = types.ModuleType("rllm.experimental.eval.types")
    rllm_exp_eval_types.AgentConfig = object  # type: ignore[attr-defined]
    rllm_exp_eval_types.Task = object  # type: ignore[attr-defined]
    rllm_types = types.ModuleType("rllm.types")
    rllm_types.Episode = object  # type: ignore[attr-defined]
    rllm_types.Trajectory = object  # type: ignore[attr-defined]

    for mod_name, mod_obj in {
        "rllm": rllm_mod,
        "rllm.data": rllm_data,
        "rllm.experimental": rllm_exp,
        "rllm.experimental.eval": rllm_exp_eval,
        "rllm.experimental.eval.types": rllm_exp_eval_types,
        "rllm.types": rllm_types,
    }.items():
        monkeypatch.setitem(sys.modules, mod_name, mod_obj)

    cookbook_dir = str(_REPO_ROOT / "mobilegym-rl" / "cookbooks" / "mobilegym")
    monkeypatch.syspath_prepend(cookbook_dir)

    flow = _load_module("_test_mobilegym_flow", "mobilegym-rl/cookbooks/mobilegym/mobilegym_flow.py")
    try:
        assert flow.RuntimeConfig().env_url == "http://127.0.0.1:4182"

        flow.set_config(flow.RuntimeConfig(eval_mode="grounded", max_steps=30))

        class _TaskWithBudget:
            id = "fake.BudgetTask"
            difficulty = "L3"
            max_steps = 15
            answer_fields = [{"id": "ans", "label": "Answer", "type": "text"}]

        class _TaskByDifficulty:
            id = "fake.DiffTask"
            difficulty = "L2"
            answer_fields = None

        assert flow._resolve_max_steps(_TaskWithBudget()) == 30  # 15 + 15 grounded bonus
        assert flow._resolve_max_steps(_TaskByDifficulty()) == 30

        state = flow.WorkerState()
        fake_env = MagicMock()
        state.run_dir = tmp_path / "step0"
        state.ensure_browser_log_dir(fake_env)
        state.ensure_browser_log_dir(fake_env)
        assert fake_env.set_browser_log_dir.call_count == 1
        fake_env.set_browser_log_dir.assert_called_with(tmp_path / "step0" / "browser_logs")

        state.run_dir = tmp_path / "step1"
        state.ensure_browser_log_dir(fake_env)
        assert fake_env.set_browser_log_dir.call_count == 2
        fake_env.set_browser_log_dir.assert_called_with(tmp_path / "step1" / "browser_logs")
    finally:
        sys.modules.pop("_test_mobilegym_flow", None)
