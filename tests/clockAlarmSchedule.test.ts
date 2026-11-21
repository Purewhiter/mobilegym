import { describe, expect, it } from 'vitest';
import { fromLocalParts } from '../os/TimeService';
import type { Alarm } from '../system/Clock/types';
import { alarmWeekdayMask, getAlarmTime, getNextTrigger, getShiftTodayIndex } from '../system/Clock/utils';

const oneTime: Alarm = {
  id: 'trip', hour: 4, minute: 36, repeat: 'once', enabled: true, vibrate: true, autoDelete: false,
};
const november = (day: number, hour = 0, minute = 0) => fromLocalParts(2026, 10, day, hour, minute);

describe('Clock alarm schedules', () => {
  it('keeps the next-occurrence rule for existing one-time alarms', () => {
    expect(getNextTrigger(oneTime, november(14))).toBe(november(14, 4, 36).getTime());
    expect(getNextTrigger(oneTime, november(14, 4, 36))).toBe(november(15, 4, 36).getTime());
  });

  it('respects multiple selected weekdays and skips a time that already passed', () => {
    const alarm: Alarm = { ...oneTime, repeat: 'custom', daysOfWeek: [1, 6] };
    expect(getNextTrigger(alarm, november(14))).toBe(november(14, 4, 36).getTime());
    expect(getNextTrigger(alarm, november(14, 4, 36))).toBe(november(16, 4, 36).getTime());
    expect(alarmWeekdayMask(alarm.daysOfWeek)).toBe(66);
  });

  it('starts the shift cycle on the chosen date and returns the next active day’s time', () => {
    const alarm: Alarm = { ...oneTime, repeat: 'shift', shift: {
      startDate: '2026-11-21',
      days: [{ hour: 4, minute: 36 }, null, { hour: 7, minute: 5 }, null],
    } };
    expect(getNextTrigger(alarm, november(14))).toBe(november(21, 4, 36).getTime());
    const next = getNextTrigger(alarm, november(21, 4, 36));
    expect(next).toBe(november(23, 7, 5).getTime());
    expect(getAlarmTime(alarm, next)).toEqual({ hour: 7, minute: 5 });
    expect(getNextTrigger(alarm, november(28))).toBe(november(29, 4, 36).getTime());
  });

  it('moves to the next cycle after a single active day passes', () => {
    const alarm: Alarm = { ...oneTime, repeat: 'shift', shift: {
      startDate: '2026-11-21', days: [{ hour: 4, minute: 36 }, null],
    } };
    expect(getNextTrigger(alarm, november(21, 9))).toBe(november(23, 4, 36).getTime());
  });

  it('does not schedule an empty custom or shift rule', () => {
    expect(getNextTrigger({ ...oneTime, repeat: 'custom', daysOfWeek: [] }, november(14))).toBeNull();
    expect(getNextTrigger({ ...oneTime, repeat: 'shift', shift: {
      startDate: '2026-11-21', days: [null, null],
    } }, november(14))).toBeNull();
  });

  it('identifies which shift cycle day matches today', () => {
    const shift = {
      startDate: '2026-11-21',
      days: [{ hour: 7, minute: 0 }, { hour: 8, minute: 0 }, null, { hour: 9, minute: 0 }],
    };
    expect(getShiftTodayIndex(shift, november(20))).toBe(-1);
    expect(getShiftTodayIndex(shift, november(21))).toBe(0);
    expect(getShiftTodayIndex(shift, november(22))).toBe(1);
    expect(getShiftTodayIndex(shift, november(25))).toBe(0);
  });
});
