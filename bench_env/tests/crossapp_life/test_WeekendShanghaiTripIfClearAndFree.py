from __future__ import annotations

import pytest

from bench_env.task.calendar.app import Calendar
from bench_env.task.crossapp_life.defs.WeekendShanghaiTripIfClearAndFree import WeekendShanghaiTripIfClearAndFree
from bench_env.tests.conftest import make_judge_input
from bench_env.tests.task_defs._defs_runner import (
    run_definition_contract,
    run_derived_specific_regressions,
    run_hard_offline_cases,
    run_hard_specific_regressions,
)
from bench_env.tests.task_defs._shared_derived import TARGET_DATE, TEST_OS_STATE, _base_apps_state


SUITE = "crossapp_life"
TASK_NAME = "WeekendShanghaiTripIfClearAndFree"


def test_definition_contract() -> None:
    run_definition_contract(SUITE, TASK_NAME)


def test_hard_offline_cases() -> None:
    run_hard_offline_cases(TASK_NAME)


def test_hard_specific_regressions() -> None:
    run_hard_specific_regressions(TASK_NAME)


def test_derived_specific_regressions() -> None:
    run_derived_specific_regressions(TASK_NAME)


@pytest.mark.parametrize(
    ("start_date", "start_time", "end_date", "end_time", "all_day", "enabled", "failed_field"),
    [
        (TARGET_DATE, "12:00", TARGET_DATE, "13:00", False, True, None),
        (TARGET_DATE, "12:00", TARGET_DATE, "13:00", False, False, "alarm"),
        (TARGET_DATE, "11:30", TARGET_DATE, "12:30", False, True, "no_weekend_trip_note"),
        ("2026-03-20", "23:00", TARGET_DATE, "01:00", False, True, "no_weekend_trip_note"),
        (TARGET_DATE, "00:00", "2026-03-22", "00:00", True, True, "no_weekend_trip_note"),
    ],
    ids=["noon", "disabled-alarm", "overlaps-noon", "overnight", "all-day"],
)
def test_morning_conflict_and_alarm_state(start_date, start_time, end_date, end_time, all_day, enabled, failed_field):
    task = WeekendShanghaiTripIfClearAndFree(contact="张三")
    init_apps = _base_apps_state(rail_searched=False, rainy=False, wechat_sent=False)
    curr_apps = _base_apps_state(rail_searched=True, rainy=False, wechat_sent=True)
    event = {
        "id": "existing-event",
        "title": "其他安排",
        "startTs": Calendar.timestamp(start_date, start_time),
        "endTs": Calendar.timestamp(end_date, end_time),
        "allDay": all_day,
    }
    init_apps["calendar"]["events"] = curr_apps["calendar"]["events"] = [event]
    alarm = {"id": "existing-alarm", "hour": 7, "minute": 0, "enabled": False}
    init_apps["clock"]["alarms"] = [alarm]
    curr_apps["clock"]["alarms"] = [{**alarm, "enabled": enabled}]
    curr_apps["notes"]["notes"] = [{"id": "trip-note", "title": "周末成都计划", "content": "G101 晴 08:00"}]

    result = task.evaluate(make_judge_input(
        {"apps": init_apps, "os": TEST_OS_STATE},
        {"apps": curr_apps, "os": TEST_OS_STATE},
    ))

    assert result.judge_error is None
    assert result.success is (failed_field is None), result.issues
    if failed_field is not None:
        failed = {issue["field"]: issue for issue in result.issues if not issue["passed"]}
        assert failed_field in failed
        if failed_field == "alarm":
            assert failed["alarm"]["actual"]["enabled"] is False
