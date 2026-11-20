"""Verify time preservation through the Calendar editor's save button."""

import datetime

import pytest


def _epoch_ms(value: datetime.datetime) -> int:
    return round(value.timestamp() * 1000)


@pytest.mark.live
@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize("case", ["title_only", "unchanged_time_blur", "change_start", "multi_day_all_day"])
async def test_edit_event_preserves_existing_time_unless_changed(env, case):
    await env.reset(app_ids=["calendar"])

    all_day = case == "multi_day_all_day"
    start = datetime.datetime(2026, 11, 20) if all_day else datetime.datetime(2026, 11, 20, 15, 30, 17, 321000)
    end = start + (datetime.timedelta(days=3) if all_day else datetime.timedelta(hours=1, seconds=11))
    event = {
        "id": "editor-timestamp-regression",
        "type": "event",
        "title": "Existing event",
        "allDay": all_day,
        "startTs": _epoch_ms(start),
        "endTs": _epoch_ms(end),
    }
    await env.set_state({"apps": {"calendar": {"events": [event]}}})
    await env.page.evaluate("id => window.__OS__.openApp('calendar', '/event/' + id + '/edit')", event["id"])
    title = env.page.locator("input").first
    await env.page.wait_for_function("""() => document.querySelector('input')?.value === 'Existing event'""")

    if case == "unchanged_time_blur":
        await env.page.locator('input[placeholder="09:00"]').focus()
        await env.page.locator('input[placeholder="10:00"]').focus()
    await title.fill("Renamed event")
    if case == "change_start":
        await env.page.locator('input[placeholder="09:00"]').fill("16:45")
    await env.page.locator('[data-action="calendar.eventEditor.save"]').click()

    saved = (await env.get_final_state())["apps"]["calendar"]["events"][0]
    assert saved["title"] == "Renamed event"
    expected_start = start.replace(hour=16, minute=45, second=0, microsecond=0) if case == "change_start" else start
    assert saved["startTs"] == _epoch_ms(expected_start)
    assert saved["endTs"] == _epoch_ms(expected_start + (end - start))


@pytest.mark.live
@pytest.mark.asyncio(loop_scope="session")
async def test_new_event_reminders_use_full_row_and_preserve_draft_selections(env):
    await env.reset(app_ids=["calendar"])
    await env.page.evaluate("() => window.__OS__.openApp('calendar', '/new-event')")
    await env.page.locator("input").first.fill("Reminder regression")
    row = env.page.locator('[data-trigger="nav.newEvent"]').filter(has_text="提醒")
    bounds = await row.bounding_box()
    assert bounds
    await row.click(position={"x": 8, "y": bounds["height"] - 6})
    await env.page.get_by_role("heading", name="提醒设置").wait_for()

    default = env.page.get_by_role("checkbox", name="开始时", exact=True)
    one_hour = env.page.get_by_role("checkbox", name="1小时前", exact=True)
    await one_hour.click()
    assert await default.is_checked() and await one_hour.is_checked()
    switch = env.page.get_by_role("switch", name="提醒", exact=True)
    await switch.click()
    assert await one_hour.count() == 0
    await switch.click()
    assert await default.is_checked() and await one_hour.is_checked()
    await default.click()

    await env.page.evaluate("() => window.__OS__.handleBack()")
    await row.wait_for()
    assert "1小时前" in await row.inner_text()
    assert (await env.get_state())["apps"]["calendar"]["events"] == []
    await env.page.locator('[data-action="calendar.eventEditor.save"]').click()

    saved = (await env.get_final_state())["apps"]["calendar"]["events"][0]
    assert saved["title"] == "Reminder regression"
    assert saved["reminderMinutesBefore"] == 60
    assert "additionalReminderMinutesBefore" not in saved


@pytest.mark.live
@pytest.mark.asyncio(loop_scope="session")
async def test_edit_event_saves_additional_reminders_and_clears_them_when_disabled(env):
    await env.reset(app_ids=["calendar"])
    start = _epoch_ms(datetime.datetime(2026, 11, 20, 15, 30))
    event = {
        "id": "reminder-regression",
        "type": "event",
        "title": "Existing reminder",
        "allDay": False,
        "startTs": start,
        "endTs": start + 60 * 60 * 1000,
        "reminderMinutesBefore": 15,
    }
    await env.set_state({"apps": {"calendar": {"events": [event]}}})
    await env.page.evaluate("() => window.__OS__.openApp('calendar', '/event/reminder-regression/edit')")
    row = env.page.locator('[data-trigger="nav.eventEdit"]:visible').filter(has_text="提醒")
    save = env.page.locator('[data-action="calendar.eventEditor.save"]:visible')
    await row.click()
    await env.page.get_by_role("checkbox", name="1小时前", exact=True).click()
    await env.page.get_by_role("button", name="返回", exact=True).click()
    await save.click()

    saved = (await env.get_final_state())["apps"]["calendar"]["events"][0]
    assert saved["reminderMinutesBefore"] == 15
    assert saved["additionalReminderMinutesBefore"] == [60]
    await env.page.wait_for_function("() => window.__OS__.getAppRoute()?.path === '/event/reminder-regression'")
    detail = env.page.locator('[data-resident-screen="active"]')
    await detail.get_by_text("15分钟前、1小时前", exact=True).wait_for()
    await detail.get_by_role("button", name="编辑", exact=True).click()
    await env.page.wait_for_function("() => window.__OS__.getAppRoute()?.path === '/event/reminder-regression/edit'")
    await row.click()
    assert await env.page.get_by_role("checkbox", name="15分钟前", exact=True).is_checked()
    assert await env.page.get_by_role("checkbox", name="1小时前", exact=True).is_checked()
    await env.page.get_by_role("switch", name="提醒", exact=True).click()
    await env.page.get_by_role("button", name="返回", exact=True).click()
    await save.click()

    saved = (await env.get_final_state())["apps"]["calendar"]["events"][0]
    assert saved["reminderMinutesBefore"] is None
    assert "additionalReminderMinutesBefore" not in saved


@pytest.mark.live
@pytest.mark.asyncio(loop_scope="session")
async def test_all_day_reminders_follow_the_calendar_default_time(env):
    await env.reset(app_ids=["calendar"])
    await env.set_state({"apps": {"calendar": {"settings": {"defaultAllDayReminder": "9_am_day_before"}}}})
    await env.page.evaluate("() => window.__OS__.openApp('calendar', '/new-event')")
    await env.page.get_by_text("全天事件", exact=True).locator("..").locator(".cursor-pointer").click()
    await env.page.locator('[data-trigger="nav.newEvent"]').filter(has_text="提醒").click()
    assert await env.page.get_by_role("checkbox", name="前一天 09:00", exact=True).is_checked()
    assert not await env.page.get_by_role("checkbox", name="当天 09:00", exact=True).is_checked()
