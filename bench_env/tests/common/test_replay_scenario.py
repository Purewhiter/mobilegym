"""Offline tests for versioned scenario_snapshot.json recording and replay reconstruction."""

from __future__ import annotations

import copy
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from bench_env.agent.base import AgentStepRecord
from bench_env.agent.replay import (
    REPLAY_DIR_ENV,
    RecordedScenario,
    ReplayAgent,
    load_recorded_scenario,
    recorded_start_times,
)
from bench_env.env.base import Action, ActionType, Observation, StepResult
from bench_env.env.mobile_gym import MobileGymEnv, build_initial_state_patch
from bench_env.env.recorder import (
    SCENARIO_SNAPSHOT_FILENAME,
    SCENARIO_SNAPSHOT_SCHEMA_VERSION,
    RunRecorder,
)
from bench_env.env.stopwatch import StopWatch
from bench_env.runner.base import Controller
from bench_env.task.base import BaseTask


def _answer(payload: dict) -> str:
    return f"<think>step</think>\n<ANSWER>\n{json.dumps(payload, ensure_ascii=False)}\n</ANSWER>"


class _FakeEnv:
    """In-memory mock environment supporting boot time, seed, state, and device FS."""

    supports_state_injection = True

    def __init__(
        self,
        *,
        initial_state: dict[str, Any] | None = None,
        device_fs: dict[str, Any] | None = None,
        sim_boot_time: int = 1793367062000,
    ):
        self.url = "http://127.0.0.1:3000"
        self.stopwatch = StopWatch()
        self._default_state = copy.deepcopy(
            initial_state
            or {
                "os": {
                    "tasks": [{"taskId": "t0"}],
                    "activeAppId": None,
                    "settings": {"global": {"wifiEnabled": True}},
                    "providers": {"contacts": {"contacts": [{"id": "c1", "name": "Default"}]}},
                },
                "apps": {
                    "wechat": {"contacts": [{"name": "Default"}], "darkMode": False},
                    "answer_sheet": {"question": "", "fields": [], "answers": {}, "submitted": False},
                },
            }
        )
        self.state = copy.deepcopy(self._default_state)
        self.device_fs = copy.deepcopy(device_fs)
        self.sim_boot_time: int | None = sim_boot_time
        self._episode_sim_time: int | str | None = None
        self.random_seed: int | None = None
        self.agent_message: str | None = None
        self.agent_answer: str | None = None
        self.events: list[str] = []
        self.imported_fs: list[dict[str, Any]] = []
        self.applied_patches: list[dict[str, Any]] = []

    def begin_episode(self, task_id: str, *, sim_time=None) -> None:
        self._episode_sim_time = sim_time
        if isinstance(sim_time, int):
            self.sim_boot_time = sim_time
        self.events.append(f"begin_episode:{sim_time}")

    async def reset(self, app_ids=None) -> None:
        self.state = copy.deepcopy(self._default_state)
        self.events.append("reset")

    async def apply_random_seed(self, task_id: str, *, seed=None) -> int:
        if seed is not None:
            self.random_seed = int(seed) if str(seed).isdigit() else 999999
        else:
            self.random_seed = 424242
        self.events.append(f"apply_random_seed:{self.random_seed}")
        return self.random_seed

    async def export_device_fs(self, *, only_if_modified: bool = False) -> dict[str, Any] | None:
        self.events.append(f"export_device_fs:only_if_modified={only_if_modified}")
        return copy.deepcopy(self.device_fs)

    async def import_device_fs(self, fs_snapshot: dict[str, Any], *, app_ids=None) -> None:
        self.device_fs = copy.deepcopy(fs_snapshot)
        self.imported_fs.append(copy.deepcopy(fs_snapshot))
        self.events.append("import_device_fs")

    async def get_state(self, *, required_apps=None) -> dict[str, Any]:
        return copy.deepcopy(self.state)

    async def get_final_state(self, *, required_apps=None) -> dict[str, Any]:
        return copy.deepcopy(self.state)

    async def set_state(self, patch: dict[str, Any], *, deep: bool = True, reload: bool = False) -> None:
        self.applied_patches.append(copy.deepcopy(patch))
        self.events.append(f"set_state:deep={deep}")
        for app_id, app_patch in (patch.get("apps") or {}).items():
            if deep:
                self.state.setdefault("apps", {}).setdefault(app_id, {}).update(copy.deepcopy(app_patch))
            else:
                self.state.setdefault("apps", {})[app_id] = copy.deepcopy(app_patch)
        for os_k, os_v in (patch.get("os") or {}).items():
            self.state.setdefault("os", {})[os_k] = copy.deepcopy(os_v)

    async def restore_initial_state(self, initial_state: dict[str, Any]) -> dict[str, Any]:
        patch = build_initial_state_patch(initial_state, self.state)
        self.events.append("restore_initial_state")
        if patch:
            await self.set_state(patch, deep=False, reload=False)
        return patch

    async def wait_idle(self, *, quiet_ms: int = 50, timeout_ms: int = 3000) -> None:
        self.events.append("wait_idle")

    async def open_app(self, app_name: str, timeout_ms: int = 8000, wait_stable: bool = False) -> None:
        self.events.append(f"open_app:{app_name}")

    async def get_observation(self) -> Observation:
        return Observation(route={"app": "wechat", "path": "/"}, state=copy.deepcopy(self.state), step_idx=0)

    async def step(self, action: Action) -> StepResult:
        if action.action_type == ActionType.COMPLETE:
            self.agent_message = action.data.get("return", "")
            return StepResult(
                observation=Observation(route={"app": "wechat", "path": "/"}, state=copy.deepcopy(self.state), step_idx=1),
                done=True,
                info={"stop_reason": ActionType.COMPLETE},
            )
        return StepResult(
            observation=Observation(route={"app": "wechat", "path": "/"}, state=copy.deepcopy(self.state), step_idx=1),
            done=False,
        )


class _ScriptedAgent:
    def __init__(self, responses: list[str]):
        self.name = "ScriptedAgent"
        self.history: list[AgentStepRecord] = []
        self._responses = list(responses)
        self._idx = 0

    def reset(self, task: str) -> None:
        self._idx = 0
        self.history.clear()

    def reset_history(self) -> None:
        self.history.clear()

    def act(self, obs: Observation) -> Action:
        raw = self._responses[self._idx]
        self._idx += 1
        action = Action(ActionType.COMPLETE, {"return": "done"}, raw_response=raw)
        self.history.append(AgentStepRecord(step_idx=obs.step_idx, observation=obs, action=action, llm_response=raw))
        return action


class _DriftingParamTask(BaseTask):
    """Task whose sampler changes between recording and replay (simulating sampler drift)."""

    templates = ["联系 {contact} 并发送 {code}"]
    apps = ["wechat"]
    parameters = {
        "contact": {"type": "enum", "values": ["Alice"], "default": "Alice"},
        "code": {"type": "enum", "values": ["1111"], "default": "1111"},
    }

    async def _prepare(self, env: Any) -> None:
        env.events.append("_prepare")
        await env.set_state({"apps": {"wechat": {"contacts": [{"name": "Alice"}], "darkMode": True}}})

    async def _post_sample(self, env: Any) -> None:
        env.events.append("_post_sample")
        await env.set_state({"apps": {"wechat": {"expectedCode": self.p.code}}})

    def check_goals(self, input):
        return [{"field": "ok", "expected": True, "actual": True, "passed": True}]


class _GroundedTask(BaseTask):
    templates = ["查询 {city} 天气"]
    apps = ["wechat"]
    parameters = {
        "city": {"type": "enum", "values": ["北京"], "default": "北京"},
    }
    answer_fields = [{"label": "{city}温度", "type": "text"}]

    def get_expected_response(self, input):
        return ["25"]


# ==================== Recording Side Tests ====================


@pytest.mark.asyncio
async def test_controller_persists_versioned_scenario_snapshot_and_meta_pointer(tmp_path):
    fs_snap = {
        "nodes": [{"id": "file_1", "name": "report.txt", "type": "file", "path": "/sdcard/Download/report.txt", "content": {"blob": "b1"}}],
        "timeZone": "Asia/Shanghai",
        "blobs": {"b1": {"type": "text/plain", "dataBase64": "aGVsbG8="}},
    }
    env = _FakeEnv(device_fs=fs_snap, sim_boot_time=1793367062000)
    task = _DriftingParamTask(_seed=42)
    task._suite = "wechat"
    agent = _ScriptedAgent([_answer({"action": "COMPLETE", "return": "ok"})])

    recorder = RunRecorder(tmp_path, save_trajectory=True, save_screenshots=False)
    run_dir = recorder.start_run(agent="ScriptedAgent", model_name="mock")
    exec_result, init_obs, last_obs, episode, _ = await Controller.run_loop(
        env, agent, task, max_steps=5, recorder=recorder, eval_mode="text",
    )
    assert exec_result.error is None
    episode.finish({"id": task.id, "is_success": True})
    recorder.finish_run()

    ep_dir = run_dir / "trajectory" / "wechat__DriftingParamTask"
    meta = json.loads((ep_dir / "meta.json").read_text(encoding="utf-8"))
    snap_path = ep_dir / SCENARIO_SNAPSHOT_FILENAME
    assert meta["scenario_snapshot"] == SCENARIO_SNAPSHOT_FILENAME
    assert meta["task_id"] == "wechat._DriftingParamTask"
    assert meta["sim_boot_time"] == 1793367062000
    assert snap_path.is_file()

    snap = json.loads(snap_path.read_text(encoding="utf-8"))
    assert snap["schema_version"] == SCENARIO_SNAPSHOT_SCHEMA_VERSION
    assert snap["task_id"] == "wechat._DriftingParamTask"
    assert snap["task_name"] == "联系 Alice 并发送 1111"
    assert snap["apps"] == ["wechat"]
    assert snap["params"] == {"contact": "Alice", "code": "1111"}
    assert snap["sim_boot_time"] == 1793367062000
    assert snap["random_seed"] == "424242"
    assert snap["initial_state"]["apps"]["wechat"]["darkMode"] is True
    assert snap["initial_state"]["apps"]["wechat"]["expectedCode"] == "1111"
    assert snap["device_fs"] == fs_snap


@pytest.mark.asyncio
async def test_scenario_snapshot_omits_device_fs_when_untouched(tmp_path):
    env = _FakeEnv(device_fs=None, sim_boot_time=1793367062000)
    task = _DriftingParamTask(_seed=42)
    task._suite = "wechat"
    agent = _ScriptedAgent([_answer({"action": "COMPLETE", "return": "ok"})])

    recorder = RunRecorder(tmp_path, save_trajectory=True, save_screenshots=False)
    run_dir = recorder.start_run(agent="ScriptedAgent", model_name="mock")
    _, _, _, episode, _ = await Controller.run_loop(
        env, agent, task, max_steps=5, recorder=recorder, eval_mode="text",
    )
    episode.finish({"id": task.id, "is_success": True})
    recorder.finish_run()

    snap = json.loads((run_dir / "trajectory" / "wechat__DriftingParamTask" / SCENARIO_SNAPSHOT_FILENAME).read_text(encoding="utf-8"))
    assert "device_fs" not in snap


def test_episode_recorder_save_scenario_snapshot_updates_meta(tmp_path):
    recorder = RunRecorder(tmp_path, save_trajectory=True, save_screenshots=False)
    run_dir = recorder.start_run(agent="a", model_name="m")
    ep = recorder.start_episode(task_id="notes.Test", task_name="做笔记")
    path = ep.save_scenario_snapshot({"task_id": "notes.Test", "task_name": "做笔记", "params": {"n": 1}})
    recorder.finish_run()

    assert path is not None and path.is_file()
    snap = json.loads(path.read_text(encoding="utf-8"))
    assert snap["schema_version"] == 1
    assert snap["params"] == {"n": 1}
    meta = json.loads((run_dir / "trajectory" / "notes_Test" / "meta.json").read_text(encoding="utf-8"))
    assert meta["scenario_snapshot"] == SCENARIO_SNAPSHOT_FILENAME


# ==================== Replay Helper & Legacy Fallback Tests ====================


def test_load_recorded_scenario_reads_snapshot_and_validates_schema_version(tmp_path):
    ep_dir = tmp_path / "trajectory" / "ebay_BuyItem"
    ep_dir.mkdir(parents=True)
    (ep_dir / "meta.json").write_text(
        json.dumps({"task_id": "ebay.BuyItem", "task_name": "买一个风扇", "trial_id": 0, "scenario_snapshot": SCENARIO_SNAPSHOT_FILENAME}),
        encoding="utf-8",
    )
    (ep_dir / SCENARIO_SNAPSHOT_FILENAME).write_text(
        json.dumps({
            "schema_version": 1,
            "task_id": "ebay.BuyItem",
            "task_name": "买一个风扇",
            "apps": ["ebay"],
            "params": {"item": "fan"},
            "sim_boot_time": 1794000000000,
            "random_seed": "778899",
            "initial_state": {"os": {}, "apps": {"ebay": {"products": {"1": {"price": 1.23}}}}},
        }),
        encoding="utf-8",
    )

    by_id = load_recorded_scenario(tmp_path, "ebay.BuyItem")
    by_name = load_recorded_scenario(tmp_path / "trajectory", "买一个风扇")
    assert by_id is not None and by_name is not None
    assert by_id.has_snapshot is True
    assert by_id.schema_version == 1
    assert by_id.params == {"item": "fan"}
    assert by_id.sim_boot_time == 1794000000000
    assert by_id.random_seed == "778899"
    assert by_id.initial_state["apps"]["ebay"]["products"]["1"]["price"] == 1.23
    assert by_name.task_id == "ebay.BuyItem"
    assert recorded_start_times(tmp_path) == {"ebay.BuyItem": 1794000000000}

    # Unsupported future schema version fails loudly.
    (ep_dir / SCENARIO_SNAPSHOT_FILENAME).write_text(
        json.dumps({"schema_version": 99, "task_id": "ebay.BuyItem", "task_name": "买一个风扇"}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Unsupported scenario_snapshot schema_version"):
        load_recorded_scenario(tmp_path, "ebay.BuyItem")


def test_load_recorded_scenario_falls_back_to_legacy_meta_and_results(tmp_path):
    ep_dir = tmp_path / "trajectory" / "clock_OldTask"
    ep_dir.mkdir(parents=True)
    (ep_dir / "meta.json").write_text(
        json.dumps({"task_id": "clock.OldTask", "task_name": "设个闹钟", "trial_id": 0}),
        encoding="utf-8",
    )
    (tmp_path / "results.jsonl").write_text(
        json.dumps({
            "id": "clock.OldTask",
            "trial_id": 0,
            "apps": ["clock"],
            "start_time": "2026-10-30T21:38:41.649764",
            "execution": {"random_seed": 314159},
        }) + "\n",
        encoding="utf-8",
    )

    scenario = load_recorded_scenario(tmp_path, "clock.OldTask")
    assert scenario is not None
    assert scenario.has_snapshot is False
    assert scenario.schema_version is None
    assert scenario.sim_boot_time == "2026-10-30T21:38:41"
    assert scenario.random_seed == 314159
    assert scenario.apps == ["clock"]
    assert scenario.initial_state is None
    assert scenario.device_fs is None


# ==================== Independent Replay Reconstruction Tests ====================


@pytest.mark.asyncio
async def test_replay_reconstructs_full_scenario_despite_sampler_drift(tmp_path, monkeypatch):
    # 1. Record an episode with original sampler & custom device_fs
    fs_snap = {
        "nodes": [
            {"id": "root", "name": "/", "type": "directory", "path": "/"},
            {"id": "file_custom", "name": "note.txt", "type": "file", "path": "/sdcard/Download/note.txt", "content": {"blob": "b1"}},
        ],
        "timeZone": "Asia/Shanghai",
        "blobs": {"b1": {"type": "text/plain", "dataBase64": "Y3VzdG9t"}},
    }
    rec_env = _FakeEnv(device_fs=fs_snap, sim_boot_time=1794585088503)
    rec_task = _DriftingParamTask(_seed=1)
    rec_task._suite = "wechat"
    rec_agent = _ScriptedAgent([_answer({"action": "COMPLETE", "return": "recorded"})])

    recorder = RunRecorder(tmp_path / "rec", save_trajectory=True, save_screenshots=False)
    rec_run_dir = recorder.start_run(agent="ScriptedAgent", model_name="mock")
    _, _, _, ep, _ = await Controller.run_loop(
        rec_env, rec_agent, rec_task, max_steps=5, recorder=recorder, eval_mode="text",
    )
    ep.finish({"id": rec_task.id, "is_success": True})
    recorder.finish_run()

    # 2. Simulate sampler drift in newer code: default/enum changed to completely different values!
    class _DriftedTask(_DriftingParamTask):
        parameters = {
            "contact": {"type": "enum", "values": ["DriftedZed"], "default": "DriftedZed"},
            "code": {"type": "enum", "values": ["9999"], "default": "9999"},
        }
    _DriftedTask.__name__ = "_DriftingParamTask"

    replay_task = _DriftedTask(_seed=999)
    replay_task._suite = "wechat"
    replay_env = _FakeEnv(device_fs=None, sim_boot_time=1000)

    monkeypatch.setenv(REPLAY_DIR_ENV, str(rec_run_dir))
    replay_agent = ReplayAgent()

    exec_result, init_obs, last_obs, _, _ = await Controller.run_loop(
        replay_env, replay_agent, replay_task, max_steps=5, eval_mode="text",
    )

    assert exec_result.error is None
    assert exec_result.stop_reason == ActionType.COMPLETE
    # Recorded boot time, random seed, params, instruction, initial_state, and device_fs all restored!
    assert replay_env._episode_sim_time == 1794585088503
    assert replay_env.random_seed == 424242
    assert replay_task.params == {"contact": "Alice", "code": "1111"}
    assert replay_task.description == "联系 Alice 并发送 1111"
    assert replay_env.imported_fs == [fs_snap]
    assert replay_env.state["apps"]["wechat"]["darkMode"] is True
    assert replay_env.state["apps"]["wechat"]["expectedCode"] == "1111"
    # Verify _prepare/_post_sample were NOT re-run (independent reconstruction from snapshot)
    assert "_prepare" not in replay_env.events
    assert "_post_sample" not in replay_env.events
    # Verify exact phase ordering: reset -> import_device_fs -> apply_random_seed -> restore_initial_state -> wait_idle -> open_app
    assert replay_env.events.index("reset") < replay_env.events.index("import_device_fs")
    assert replay_env.events.index("import_device_fs") < replay_env.events.index("apply_random_seed:424242")
    assert replay_env.events.index("apply_random_seed:424242") < replay_env.events.index("restore_initial_state")
    assert replay_env.events.index("restore_initial_state") < replay_env.events.index("wait_idle")
    assert replay_env.events.index("wait_idle") < replay_env.events.index("open_app:wechat")


@pytest.mark.asyncio
async def test_grounded_mode_record_and_replay_preserves_answer_sheet_without_double_suffix(tmp_path, monkeypatch):
    rec_env = _FakeEnv(sim_boot_time=1794500000000)
    rec_task = _GroundedTask(_seed=1)
    rec_task._suite = "wechat"
    rec_agent = _ScriptedAgent([_answer({"action": "COMPLETE", "return": "ok"})])

    recorder = RunRecorder(tmp_path / "rec", save_trajectory=True, save_screenshots=False)
    rec_run_dir = recorder.start_run(agent="ScriptedAgent", model_name="mock")
    _, init_obs, _, ep, _ = await Controller.run_loop(
        rec_env, rec_agent, rec_task, max_steps=5, recorder=recorder, eval_mode="grounded",
    )
    ep.finish({"id": rec_task.id, "is_success": True})
    recorder.finish_run()

    # Original init_obs.state was NOT mutated with answer_sheet fields (side-effect diff clean),
    # while scenario_snapshot.json DOES contain the injected answer_sheet!
    assert init_obs.state["apps"]["answer_sheet"]["fields"] == []
    snap = json.loads((rec_run_dir / "trajectory" / "wechat__GroundedTask" / SCENARIO_SNAPSHOT_FILENAME).read_text(encoding="utf-8"))
    assert snap["initial_state"]["apps"]["answer_sheet"]["fields"] == [{"label": "北京温度", "type": "text"}]
    expected_desc = "查询 北京 天气 然后打开 答题卡 APP 在里面回答问题并提交"
    assert snap["task_name"] == expected_desc

    # Replay in grounded mode: suffix is NOT duplicated and answer_sheet is restored cleanly.
    monkeypatch.setenv(REPLAY_DIR_ENV, str(rec_run_dir))
    replay_agent = ReplayAgent()
    replay_task = _GroundedTask(_seed=999)
    replay_task._suite = "wechat"
    replay_env = _FakeEnv(sim_boot_time=1000)

    exec_result, _, _, _, _ = await Controller.run_loop(
        replay_env, replay_agent, replay_task, max_steps=5, eval_mode="grounded",
    )
    assert exec_result.error is None
    assert replay_task.description == expected_desc
    assert replay_env.state["apps"]["answer_sheet"]["fields"] == [{"label": "北京温度", "type": "text"}]


@pytest.mark.asyncio
async def test_legacy_recording_without_snapshot_remains_backward_compatible(tmp_path, monkeypatch):
    legacy_ep = tmp_path / "trajectory" / "wechat__DriftingParamTask"
    legacy_ep.mkdir(parents=True)
    (legacy_ep / "meta.json").write_text(
        json.dumps({
            "task_id": "wechat._DriftingParamTask",
            "task_name": "联系 Alice 并发送 1111",
            "trial_id": 0,
            "sim_boot_time": 1793367000000,
        }),
        encoding="utf-8",
    )
    (legacy_ep / "step_001_response.txt").write_text(
        _answer({"action": "COMPLETE", "return": "legacy_ok"}),
        encoding="utf-8",
    )
    (tmp_path / "results.jsonl").write_text(
        json.dumps({"id": "wechat._DriftingParamTask", "trial_id": 0, "execution": {"random_seed": 555666}}) + "\n",
        encoding="utf-8",
    )

    monkeypatch.setenv(REPLAY_DIR_ENV, str(tmp_path))
    agent = ReplayAgent()
    task = _DriftingParamTask(_seed=1)
    task._suite = "wechat"
    env = _FakeEnv(sim_boot_time=1)

    exec_result, _, _, _, _ = await Controller.run_loop(env, agent, task, max_steps=5, eval_mode="text")

    assert exec_result.error is None
    assert exec_result.stop_reason == ActionType.COMPLETE
    # Legacy recording restores boot time & random seed, then runs normal prepare/sample/post_sample.
    assert env._episode_sim_time == 1793367000000
    assert env.random_seed == 555666
    assert "_prepare" in env.events
    assert "_post_sample" in env.events
    assert "restore_initial_state" not in env.events


def test_build_initial_state_patch_filters_readonly_os_and_unchanged_or_unknown_apps():
    recorded = {
        "os": {
            "tasks": [{"taskId": "runtime_only"}],
            "activeAppId": "wechat",
            "fileSystem": {"nodes": []},
            "settings": {"global": {"wifiEnabled": False}},
            "hardware": {"battery": {"percent": 20}},
            "providers": {"contacts": {"contacts": [{"id": "c2"}]}},
        },
        "apps": {
            "wechat": {"darkMode": True},
            "notes": {"notes": []},
            "removed_legacy_app": {"x": 1},
        },
    }
    current = {
        "os": {
            "settings": {"global": {"wifiEnabled": True}},
            "hardware": {"battery": {"percent": 20}},
            "providers": {"contacts": {"contacts": [{"id": "c1"}]}},
        },
        "apps": {
            "wechat": {"darkMode": False},
            "notes": {"notes": []},
        },
    }

    patch = build_initial_state_patch(recorded, current)

    assert patch == {
        "os": {
            "settings": {"global": {"wifiEnabled": False}},
            "providers": {"contacts": {"contacts": [{"id": "c2"}]}},
        },
        "apps": {
            "wechat": {"darkMode": True},
        },
    }


@pytest.mark.asyncio
async def test_mobile_gym_env_export_and_import_device_fs_and_string_seed(monkeypatch):
    env = MobileGymEnv(url="http://localhost:3000", verbose=False)
    baseline_fs = {
        "nodes": [{"id": "seed_a", "name": "a.jpg", "type": "file", "path": "/sdcard/a.jpg", "content": {"seed": "/sdcard/a.jpg"}}],
        "timeZone": "UTC",
    }
    mutated_fs = {
        "nodes": [
            {"id": "seed_a", "name": "a.jpg", "type": "file", "path": "/sdcard/a.jpg", "createdAt": 999, "content": {"seed": "/sdcard/a.jpg"}},
        ],
        "timeZone": "UTC",
    }
    state_holder = {"fs": baseline_fs}
    applied_seeds: list[int] = []
    goto_urls: list[str] = []

    async def fake_evaluate(script: str, arg: Any = None):
        if "getBootTime" in script:
            return 1793367062000
        if "getState('fs')" in script:
            return copy.deepcopy(state_holder["fs"])
        if "putState('fs'" in script:
            state_holder["fs"] = copy.deepcopy(arg)
            return {"ok": True}
        if "setRandomSeed" in script:
            applied_seeds.append(arg)
            return None
        return None

    async def fake_goto(url: str, wait_until: str = "load", timeout: int = 60000):
        goto_urls.append(url)

    monkeypatch.setattr(env, "_page", SimpleNamespace(evaluate=fake_evaluate, goto=fake_goto))
    monkeypatch.setattr(env, "_wait_ready", AsyncMock())

    # Capture clean baseline at boot
    await env._read_boot_time()
    assert env.sim_boot_time == 1793367062000
    assert await env.export_device_fs(only_if_modified=True) is None

    # Metadata-only mutation (no blobs) is detected via baseline fingerprint diff!
    state_holder["fs"] = mutated_fs
    exported = await env.export_device_fs(only_if_modified=True)
    assert exported == mutated_fs

    # Import restores snapshot, reloads page preserving session, and keeps baseline clean
    env.begin_episode("t1", sim_time=1793367062000)
    await env.import_device_fs(mutated_fs, app_ids=["file_manager"])
    assert goto_urls == ["http://localhost:3000?simTime=1793367062000"]
    # Re-exporting after import still sees mutation vs clean baseline
    assert await env.export_device_fs(only_if_modified=True) == mutated_fs

    # Seed restoration: numeric string lossless, non-numeric string deterministic
    s1 = await env.apply_random_seed("t1", seed="2948172631")
    s2 = await env.apply_random_seed("t1", seed="custom-episode-seed")
    s3 = await env.apply_random_seed("t1", seed="custom-episode-seed")
    assert s1 == 2948172631
    assert s2 == s3
    assert applied_seeds == [2948172631, s2, s3]


def test_load_recorded_scenario_selects_matching_trial_and_falls_back_to_lowest(tmp_path):
    for trial, boot, code in ((0, 1000, "A0"), (1, 2000, "B1")):
        ep = tmp_path / "trajectory" / f"wechat_Multi_t{trial}"
        ep.mkdir(parents=True)
        (ep / "meta.json").write_text(
            json.dumps({"task_id": "wechat.Multi", "task_name": f"任务 {code}", "trial_id": trial}),
            encoding="utf-8",
        )
        (ep / SCENARIO_SNAPSHOT_FILENAME).write_text(
            json.dumps({
                "schema_version": 1,
                "task_id": "wechat.Multi",
                "task_name": f"任务 {code}",
                "params": {"code": code},
                "sim_boot_time": boot,
                "random_seed": str(trial + 10),
                "initial_state": {"os": {}, "apps": {}},
            }),
            encoding="utf-8",
        )

    s0 = load_recorded_scenario(tmp_path, "wechat.Multi", trial_id=0)
    s1 = load_recorded_scenario(tmp_path, "wechat.Multi", trial_id=1)
    s_missing = load_recorded_scenario(tmp_path, "wechat.Multi", trial_id=5)

    assert s0 is not None and s0.sim_boot_time == 1000 and s0.params == {"code": "A0"}
    assert s1 is not None and s1.sim_boot_time == 2000 and s1.params == {"code": "B1"}
    assert s_missing is not None and s_missing.sim_boot_time == 1000 and s_missing.params == {"code": "A0"}


@pytest.mark.asyncio
async def test_controller_setup_restores_from_env_var_without_replay_agent(tmp_path, monkeypatch):
    ep = tmp_path / "trajectory" / "wechat__DriftingParamTask"
    ep.mkdir(parents=True)
    (ep / "meta.json").write_text(
        json.dumps({"task_id": "wechat._DriftingParamTask", "task_name": "联系 Bob 并发送 7777", "trial_id": 0}),
        encoding="utf-8",
    )
    (ep / SCENARIO_SNAPSHOT_FILENAME).write_text(
        json.dumps({
            "schema_version": 1,
            "task_id": "wechat._DriftingParamTask",
            "task_name": "联系 Bob 并发送 7777",
            "apps": ["wechat"],
            "params": {"contact": "Bob", "code": "7777"},
            "sim_boot_time": 1795000000000,
            "random_seed": "987654",
            "initial_state": {
                "os": {"settings": {"global": {"wifiEnabled": False}}},
                "apps": {"wechat": {"contacts": [{"name": "Bob"}], "darkMode": True}},
            },
        }),
        encoding="utf-8",
    )

    monkeypatch.setenv(REPLAY_DIR_ENV, str(tmp_path))
    task = _DriftingParamTask(_seed=123)
    task._suite = "wechat"
    env = _FakeEnv(sim_boot_time=10)

    _, params = await Controller.setup(env, task, eval_mode="text")

    assert params == {"contact": "Bob", "code": "7777"}
    assert task.description == "联系 Bob 并发送 7777"
    assert env._episode_sim_time == 1795000000000
    assert env.random_seed == 987654
    assert env.state["os"]["settings"]["global"]["wifiEnabled"] is False
    assert env.state["apps"]["wechat"]["darkMode"] is True

