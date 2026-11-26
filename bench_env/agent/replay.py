"""Replay agent: re-issues the actions of a recorded GenericAgentV2 run.

Point ``MOBILE_GYM_REPLAY_DIR`` at a run's ``trajectory/`` directory (or the
run directory itself). For each episode the agent finds the recording whose
instruction matches, then returns the recorded model responses one per step,
parsed by GenericAgentV2's own parser — so the environment sees exactly the
actions the model produced, without calling a model.

Used for differential testing: record once with a real model, replay the
same trajectories against two simulator builds, and compare per-step
screenshots and final judge results. Failed trajectories are as useful as
successful ones — they still exercise real UI paths.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
from typing import Any, Optional

from bench_env.agent.base import AgentConfig, AgentStepRecord
from bench_env.agent.generic_v2 import GenericAgentV2
from bench_env.env.base import Action, ActionType, Observation
from bench_env.env.recorder import (
    SCENARIO_SNAPSHOT_FILENAME,
    SCENARIO_SNAPSHOT_SCHEMA_VERSION,
)

REPLAY_DIR_ENV = "MOBILE_GYM_REPLAY_DIR"


@dataclass
class RecordedScenario:
    """Initial scenario metadata/snapshot loaded from a recorded episode.

    When ``has_snapshot`` is True, fields come from ``scenario_snapshot.json``
    and can independently reconstruct the episode's initial state, virtual
    filesystem, params, simulated boot time, and RNG seed before step 0.
    When False, the scenario was synthesized from legacy ``meta.json`` and
    ``results.jsonl`` so older recordings remain 100% replayable.
    """

    task_id: str
    task_name: str
    episode_dir: Path
    trial_id: int = 0
    schema_version: Optional[int] = None
    apps: list[str] = field(default_factory=list)
    params: Optional[dict[str, Any]] = None
    sim_boot_time: Optional[int | str] = None
    random_seed: Optional[int | str] = None
    initial_state: Optional[dict[str, Any]] = None
    device_fs: Optional[dict[str, Any]] = None
    has_snapshot: bool = False


def _resolve_replay_roots(root: Path | str) -> tuple[Path, Path]:
    """Return ``(trajectory_root, run_root)`` whether *root* is a run dir or ``trajectory/``."""
    base = Path(root)
    trajectory_root = base / "trajectory" if (base / "trajectory").is_dir() else base
    run_root = trajectory_root.parent if trajectory_root.name == "trajectory" else base
    return trajectory_root, run_root


def _read_snapshot_file(episode_dir: Path, meta: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Read and validate ``scenario_snapshot.json`` if present in *episode_dir*."""
    rel_name = meta.get("scenario_snapshot") if isinstance(meta.get("scenario_snapshot"), str) else SCENARIO_SNAPSHOT_FILENAME
    snapshot_path = episode_dir / rel_name
    if not snapshot_path.is_file():
        return None
    data = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Invalid scenario snapshot in {snapshot_path}: expected JSON object")
    version = data.get("schema_version")
    if version is not None:
        if (
            not isinstance(version, int)
            or isinstance(version, bool)
            or version < 1
            or version > SCENARIO_SNAPSHOT_SCHEMA_VERSION
        ):
            raise ValueError(
                f"Unsupported scenario_snapshot schema_version {version!r} in {snapshot_path} "
                f"(supported: 1..{SCENARIO_SNAPSHOT_SCHEMA_VERSION})"
            )
    return data


def _recorded_entries(root: Path | str) -> list[tuple[dict[str, Any], Optional[dict[str, Any]], Path]]:
    """Every recorded episode's (meta, optional snapshot, dir), lowest trial first."""
    trajectory_root, _ = _resolve_replay_roots(root)
    if not trajectory_root.is_dir():
        return []

    dirs: dict[Path, dict[str, Any]] = {}
    for meta_path in sorted(trajectory_root.glob("*/meta.json")):
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(meta, dict):
            dirs[meta_path.parent] = meta

    for snap_path in sorted(trajectory_root.glob(f"*/{SCENARIO_SNAPSHOT_FILENAME}")):
        dirs.setdefault(snap_path.parent, {})

    entries: list[tuple[dict[str, Any], Optional[dict[str, Any]], Path]] = []
    for directory in sorted(dirs):
        meta = dirs[directory]
        snapshot = _read_snapshot_file(directory, meta)
        entries.append((meta, snapshot, directory))

    return sorted(
        entries,
        key=lambda e: int(e[0].get("trial_id") if e[0].get("trial_id") is not None else 0),
    )


def _recorded_metas(root: Path) -> list[tuple[dict, Path]]:
    """Every recorded episode's meta.json and directory, lowest trial first."""
    return [(meta, directory) for meta, _, directory in _recorded_entries(root) if meta]


def _index_recordings(root: Path) -> dict[str, Path]:
    """Map each recorded instruction to its trajectory directory (its lowest trial)."""
    index: dict[str, Path] = {}
    for meta, snapshot, directory in _recorded_entries(root):
        task_name = (snapshot or {}).get("task_name") or meta.get("task_name")
        if task_name is not None:
            index.setdefault(str(task_name), directory)
    return index


def _load_results_index(run_root: Path) -> tuple[dict[tuple[str, int], dict[str, Any]], dict[str, dict[str, Any]]]:
    """Index ``results.jsonl`` rows by ``(task_id, trial_id)`` and by ``task_id`` (lowest trial)."""
    by_trial: dict[tuple[str, int], dict[str, Any]] = {}
    by_task: dict[str, dict[str, Any]] = {}
    results = run_root / "results.jsonl"
    if not results.is_file():
        return by_trial, by_task
    records = []
    for line in results.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if isinstance(rec, dict):
            records.append(rec)
    for rec in sorted(records, key=lambda r: int(r.get("trial_id") or 0)):
        tid = rec.get("id")
        if not tid:
            continue
        tid_s = str(tid)
        trial = int(rec.get("trial_id") or 0)
        by_trial.setdefault((tid_s, trial), rec)
        by_task.setdefault(tid_s, rec)
    return by_trial, by_task


def load_recorded_scenario(
    root: Path | str,
    task_id_or_instruction: str,
    *,
    trial_id: Optional[int] = None,
) -> Optional[RecordedScenario]:
    """Load recorded scenario metadata/snapshot for *task_id_or_instruction*.

    Reads ``scenario_snapshot.json`` when present, and gracefully falls back to
    legacy ``meta.json`` + ``results.jsonl`` when replaying older recordings.
    Matches by exact ``task_id`` first, then by ``task_name`` (instruction).
    When *trial_id* is given, prefers that trial and falls back to the lowest
    recorded trial if the specific trial was not recorded.
    """
    _, run_root = _resolve_replay_roots(root)
    entries = _recorded_entries(root)
    if not entries:
        return None

    def _matches(meta: dict[str, Any], snapshot: Optional[dict[str, Any]], *, by_id: bool) -> bool:
        if by_id:
            tid = (snapshot or {}).get("task_id") or meta.get("task_id")
            return tid is not None and str(tid) == task_id_or_instruction
        tname = (snapshot or {}).get("task_name") or meta.get("task_name")
        return tname is not None and str(tname) == task_id_or_instruction

    matched: Optional[tuple[dict[str, Any], Optional[dict[str, Any]], Path]] = None
    for by_id in (True, False):
        candidates = [e for e in entries if _matches(e[0], e[1], by_id=by_id)]
        if not candidates:
            continue
        if trial_id is not None:
            exact = [e for e in candidates if int(e[0].get("trial_id") or 0) == trial_id]
            matched = exact[0] if exact else candidates[0]
        else:
            matched = candidates[0]
        break

    if matched is None:
        return None

    meta, snapshot, directory = matched
    ep_trial = int(meta.get("trial_id") or 0)
    by_trial, by_task = _load_results_index(run_root)

    task_id = str((snapshot or {}).get("task_id") or meta.get("task_id") or "")
    task_name = str((snapshot or {}).get("task_name") or meta.get("task_name") or "")
    result_row = by_trial.get((task_id, ep_trial)) or by_task.get(task_id) or {}

    if snapshot is not None:
        sim_boot_time = snapshot.get("sim_boot_time")
        if sim_boot_time is None and isinstance(meta.get("sim_boot_time"), int):
            sim_boot_time = meta["sim_boot_time"]
        if sim_boot_time is None and isinstance(result_row.get("start_time"), str):
            sim_boot_time = result_row["start_time"].split(".")[0]

        random_seed = snapshot.get("random_seed")
        if random_seed is None:
            random_seed = meta.get("random_seed")
        if random_seed is None and isinstance(result_row.get("execution"), dict):
            random_seed = result_row["execution"].get("random_seed")

        raw_params = snapshot.get("params")
        params = dict(raw_params) if isinstance(raw_params, dict) else None
        raw_apps = snapshot.get("apps")
        apps = [str(a) for a in raw_apps] if isinstance(raw_apps, list) else []
        raw_state = snapshot.get("initial_state")
        initial_state = raw_state if isinstance(raw_state, dict) else None
        raw_fs = snapshot.get("device_fs")
        device_fs = raw_fs if isinstance(raw_fs, dict) else None

        return RecordedScenario(
            task_id=task_id,
            task_name=task_name,
            episode_dir=directory,
            trial_id=ep_trial,
            schema_version=snapshot.get("schema_version", SCENARIO_SNAPSHOT_SCHEMA_VERSION),
            apps=apps,
            params=params,
            sim_boot_time=sim_boot_time,
            random_seed=random_seed,
            initial_state=initial_state,
            device_fs=device_fs,
            has_snapshot=True,
        )

    # Legacy fallback: synthesize scenario metadata from meta.json + results.jsonl
    sim_boot_time: Optional[int | str] = (
        meta["sim_boot_time"] if isinstance(meta.get("sim_boot_time"), int) else None
    )
    if sim_boot_time is None and isinstance(result_row.get("start_time"), str):
        sim_boot_time = result_row["start_time"].split(".")[0]

    random_seed = meta.get("random_seed")
    if random_seed is None and isinstance(result_row.get("execution"), dict):
        random_seed = result_row["execution"].get("random_seed")

    raw_params = meta.get("params")
    params = dict(raw_params) if isinstance(raw_params, dict) else None
    raw_apps = meta.get("apps") or result_row.get("apps")
    apps = [str(a) for a in raw_apps] if isinstance(raw_apps, list) else []

    return RecordedScenario(
        task_id=task_id,
        task_name=task_name,
        episode_dir=directory,
        trial_id=ep_trial,
        schema_version=None,
        apps=apps,
        params=params,
        sim_boot_time=sim_boot_time,
        random_seed=random_seed,
        initial_state=None,
        device_fs=None,
        has_snapshot=False,
    )


def recorded_start_times(root: Path) -> dict[str, int | str]:
    """Map each recorded task id to the simulated time its episode booted at.

    Prefers ``sim_boot_time`` from ``scenario_snapshot.json`` or ``meta.json``;
    older recordings that ran on real time fall back to their episode
    ``start_time`` from ``results.jsonl``. Like the replayed actions
    (``_index_recordings``), each task uses its lowest trial.
    """
    _, run_root = _resolve_replay_roots(root)
    times: dict[str, int | str] = {}
    for meta, snapshot, _ in _recorded_entries(root):
        tid = (snapshot or {}).get("task_id") or meta.get("task_id")
        if not tid:
            continue
        boot = (snapshot or {}).get("sim_boot_time")
        if not isinstance(boot, int):
            boot = meta.get("sim_boot_time")
        if isinstance(boot, int):
            times.setdefault(str(tid), boot)
    _, by_task = _load_results_index(run_root)
    for tid, record in by_task.items():
        start = record.get("start_time")
        if isinstance(start, str):
            times.setdefault(tid, start.split(".")[0])
    return times


class ReplayAgent(GenericAgentV2):
    def __init__(self, llm=None, config: Optional[AgentConfig] = None):
        super().__init__(llm=llm, config=config)
        root = os.environ.get(REPLAY_DIR_ENV)
        if not root:
            raise ValueError(f"ReplayAgent needs {REPLAY_DIR_ENV} pointing at a recorded run")
        self.replay_dir = Path(root)
        self._recordings = _index_recordings(self.replay_dir)
        self._responses: list[str] = []
        self._cursor = 0

    def get_recorded_scenario(
        self,
        task_id_or_instruction: str,
        *,
        trial_id: Optional[int] = None,
    ) -> Optional[RecordedScenario]:
        """Load the recorded scenario for *task_id_or_instruction* from this replay dir."""
        return load_recorded_scenario(self.replay_dir, task_id_or_instruction, trial_id=trial_id)

    @property
    def name(self) -> str:
        return "ReplayAgent"

    def reset(self, task: str) -> None:
        super().reset(task)
        recording = self._recordings.get(task)
        if recording is None:
            raise ValueError(f"no recording for instruction: {task[:80]}")
        steps = sorted(recording.glob("step_*_response.txt"))
        self._responses = [p.read_text(encoding="utf-8") for p in steps]
        self._cursor = 0

    def act(self, obs: Observation) -> Action:
        index = self._cursor
        self._cursor += 1
        if index >= len(self._responses):
            # The recording ended here (max steps or a crash); stop rather than improvise.
            action = Action(ActionType.ABORT, {"value": "replay: recording exhausted"})
            response = ""
        else:
            response = self._responses[index]
            action = self.parse_response(response)
        self._history.append(AgentStepRecord(
            step_idx=obs.step_idx, observation=obs, action=action, llm_response=response,
        ))
        self._evict_old_records(keep_recent=2)
        return action
