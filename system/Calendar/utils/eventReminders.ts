import type { strings } from '../res/strings';
import type { CalendarEvent, CalendarSettings } from '../types';

const MINUTES_PER_DAY = 24 * 60;
const TIMED_OPTIONS = [0, 5, 10, 15, 30, 60, MINUTES_PER_DAY, 2 * MINUTES_PER_DAY, 7 * MINUTES_PER_DAY];
const ALL_DAY_OPTION_DAYS = [0, 1, 2, 3, 7];
const TIMED_DEFAULTS: Record<string, number> = {
    '0_minutes_before': 0,
    '5_minutes_before': 5,
    '15_minutes_before': 15,
    '30_minutes_before': 30,
    '60_minutes_before': 60,
    '1_day_before': MINUTES_PER_DAY,
};

function allDayReminderTime(settings: CalendarSettings): number {
    return settings.defaultAllDayReminder === 'start_of_day' ? 0 : 9 * 60;
}

export function defaultEventReminder(settings: CalendarSettings, allDay: boolean): number {
    if (!allDay) return TIMED_DEFAULTS[settings.defaultReminder] ?? 0;
    return (settings.defaultAllDayReminder === '9_am_day_before' ? MINUTES_PER_DAY : 0) - allDayReminderTime(settings);
}

export function eventReminderOptions(settings: CalendarSettings, allDay: boolean, selected: number[]): number[] {
    // Keep any stored offsets selectable, including events written under an older default.
    const options = allDay ? ALL_DAY_OPTION_DAYS.map(day => day * MINUTES_PER_DAY - allDayReminderTime(settings)) : TIMED_OPTIONS;
    return [...new Set([...options, ...selected])].sort((a, b) => a - b);
}

export function readEventReminders(event: CalendarEvent): number[] {
    if (event.reminderMinutesBefore == null) return [];
    return [event.reminderMinutesBefore, ...(event.additionalReminderMinutesBefore ?? [])];
}

export function formatEventReminder(minutes: number, allDay: boolean, s: typeof strings): string {
    if (allDay) {
        const days = Math.ceil(minutes / MINUTES_PER_DAY);
        const minuteOfDay = days * MINUTES_PER_DAY - minutes;
        const time = `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`;
        const label = days === 0 ? s.reminder_day_of_event_at : days === 1 ? s.reminder_day_before_at : s.reminder_days_before_at;
        return label.replace('{days}', String(days)).replace('{time}', time);
    }
    switch (minutes) {
        case 0: return s.label_at_start;
        case 60: return s.settings_reminder_val_1_hour;
        case MINUTES_PER_DAY: return s.settings_reminder_val_1_day;
        case 2 * MINUTES_PER_DAY: return s.reminder_two_days_before;
        case 7 * MINUTES_PER_DAY: return s.reminder_one_week_before;
        default: return s.reminder_minutes_before.replace('{minutes}', String(minutes));
    }
}
