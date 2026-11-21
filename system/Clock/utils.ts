import type { Alarm, AlarmRepeat, AlarmShiftSchedule, AlarmTime } from './types';
import type { strings } from './res/strings';
import * as TimeService from '@/os/TimeService';

type ClockStrings = typeof strings;
const DAY_MS = 86_400_000;
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0];

export const pad2 = (value: number) => value.toString().padStart(2, '0');

export const formatAlarmTime = (hour: number, minute: number) => `${pad2(hour)}:${pad2(minute)}`;

export const getRepeatLabel = (repeat: AlarmRepeat, s: typeof strings): string => {
  const labels: Record<AlarmRepeat, string> = {
    once: s.alarm_repeat_once,
    daily: s.alarm_repeat_daily,
    workday: s.alarm_repeat_workday,
    holiday: s.alarm_repeat_holiday,
    weekday: s.alarm_repeat_weekday,
    custom: s.alarm_custom,
    shift: s.alarm_shift,
  };
  return labels[repeat] ?? s.alarm_repeat_once;
};

export function getAlarmWeekdays(s: ClockStrings) {
  const labels = [s.alarm_sunday, s.alarm_monday, s.alarm_tuesday, s.alarm_wednesday, s.alarm_thursday, s.alarm_friday, s.alarm_saturday];
  return WEEKDAYS.map(day => ({ day, label: labels[day] }));
}

export function getAlarmRepeatSummary(alarm: Alarm, s: ClockStrings): string {
  if (alarm.repeat === 'custom' && alarm.daysOfWeek?.length) {
    return getAlarmWeekdays(s).filter(({ day }) => alarm.daysOfWeek?.includes(day))
      .map(({ label }) => label).join(s.alarm_weekday_separator);
  }
  return getRepeatLabel(alarm.repeat, s);
}

export function alarmWeekdayMask(days: number[] = []): number {
  return days.reduce((mask, day) => Number.isInteger(day) && day >= 0 && day <= 6 ? mask | (1 << day) : mask, 0);
}

export function formatAlarmDate(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function parseAlarmDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = TimeService.fromLocalParts(year, month - 1, day);
  return formatAlarmDate(date) === value ? date : null;
}

function nextShiftTrigger(shift: AlarmShiftSchedule | undefined, baseDate: Date): number | null {
  const start = shift && parseAlarmDate(shift.startDate);
  if (!start || !shift?.days?.length) return null;
  // Compare calendar dates in UTC to count days independently of local DST.
  const calendarDay = (date: string) => TimeService.parseToTimestamp(`${date}T00:00:00Z`) / DAY_MS;
  const elapsed = calendarDay(formatAlarmDate(baseDate)) - calendarDay(shift.startDate);
  const firstIndex = Math.max(0, elapsed);
  const next = TimeService.fromTimestamp((elapsed < 0 ? start : baseDate).getTime());
  for (let offset = 0; offset <= shift.days.length; offset += 1) {
    const entry = shift.days[(firstIndex + offset) % shift.days.length];
    if (entry) {
      next.setHours(entry.hour, entry.minute, 0, 0);
      if (next.getTime() > baseDate.getTime()) return next.getTime();
    }
    next.setDate(next.getDate() + 1);
  }
  return null;
}

export const formatGmtLabel = (offsetMinutes: number) => {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `GMT${sign}${hours}:${pad2(minutes)}`;
};

export const getNextTrigger = (alarm: Alarm, baseDate: Date): number | null => {
  if (alarm.repeat === 'shift') return nextShiftTrigger(alarm.shift, baseDate);
  const next = TimeService.fromTimestamp(baseDate.getTime());
  next.setHours(alarm.hour, alarm.minute, 0, 0);
  const moveToNextDay = () => {
    next.setDate(next.getDate() + 1);
    next.setHours(alarm.hour, alarm.minute, 0, 0);
  };

  if (alarm.repeat === 'custom' || alarm.repeat === 'weekday' || alarm.repeat === 'workday' || alarm.repeat === 'holiday') {
    const mask = alarm.repeat === 'custom' ? alarmWeekdayMask(alarm.daysOfWeek)
      : alarm.repeat === 'holiday' ? (1 << 0) | (1 << 6) : 0b0111110;
    for (let offset = 0; offset <= 7; offset += 1) {
      if ((mask & (1 << next.getDay())) && next.getTime() > baseDate.getTime()) return next.getTime();
      moveToNextDay();
    }
    return null;
  }

  if (next.getTime() > baseDate.getTime()) {
    return next.getTime();
  }

  moveToNextDay();
  return next.getTime();
};

export function getAlarmTime(alarm: Alarm, trigger: number | null): AlarmTime {
  if (alarm.repeat === 'shift' && trigger !== null) {
    const next = TimeService.fromTimestamp(trigger);
    return { hour: next.getHours(), minute: next.getMinutes() };
  }
  return { hour: alarm.hour, minute: alarm.minute };
}

export const formatCountdownText = (targetTime: number | null, baseTime: number, s: ClockStrings) => {
  if (targetTime === null) return s.alarm_no_next_trigger;
  const diffMs = Math.max(0, targetTime - baseTime);
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  const dayPart = days ? `${days}${s.alarm_rings_in_days_infix}` : '';
  const hourPart = hours ? `${hours}${s.alarm_rings_in_hours_infix}` : '';
  return `${dayPart}${hourPart}${minutes}${s.alarm_rings_in_minutes_suffix}`;
};

export const getNextAlarmText = (alarms: Alarm[], now: Date, s: ClockStrings) => {
  let nextTime: number | null = null;
  for (const alarm of alarms) {
    if (!alarm.enabled) continue;
    const trigger = getNextTrigger(alarm, now);
    if (trigger !== null && (nextTime === null || trigger < nextTime)) nextTime = trigger;
  }
  return nextTime === null ? s.alarm_no_alarms : formatCountdownText(nextTime, now.getTime(), s);
};

export const getCityTime = (offsetMinutes: number, base: Date) => {
  const utc = base.getTime() + base.getTimezoneOffset() * 60000;
  return TimeService.fromTimestamp(utc + offsetMinutes * 60000);
};

export const formatCityDiff = (offsetMinutes: number, base: Date, localTimeLabel: string) => {
  const localOffsetHours = -base.getTimezoneOffset() / 60;
  const cityOffsetHours = offsetMinutes / 60;
  const diff = cityOffsetHours - localOffsetHours;
  if (diff === 0) return localTimeLabel;
  const abs = Math.abs(diff);
  const hours = Math.floor(abs);
  const minutes = Math.round((abs - hours) * 60);
  const minutesText = minutes > 0 ? `${minutes}分钟` : '';
  return `${diff > 0 ? '快' : '慢'}${hours}小时${minutesText}`;
};

export const getShiftTodayIndex = (schedule: AlarmShiftSchedule, now: Date): number => {
  if (!schedule.days.length) return -1;
  const start = parseAlarmDate(schedule.startDate);
  if (!start) return -1;
  const todayStart = TimeService.fromLocalParts(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((todayStart.getTime() - start.getTime()) / 86_400_000);
  if (diffDays < 0) return -1;
  return diffDays % schedule.days.length;
};

export const formatCityDate = (date: Date, monthSuffix: string, daySuffix: string) =>
  `${date.getMonth() + 1}${monthSuffix}${date.getDate()}${daySuffix}`;
