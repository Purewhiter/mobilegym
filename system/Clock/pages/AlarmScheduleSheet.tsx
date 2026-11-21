import React, { useEffect, useState } from 'react';
import { formatDateTimeForLocale, fromLocalParts, getDate } from '../../../os/TimeService';
import { useAppStrings } from '../../../os/useAppStrings';
import { Switch } from '../components/Switch';
import { WheelColumn } from '../components/WheelColumn';
import { ALARM_HOURS, ALARM_MINUTES, DEFAULT_SHIFT_CYCLE, SHIFT_CYCLE_OPTIONS } from '../constants';
import { useClockGestures } from '../hooks/useClockGestures';
import { IcCheck, IcNavBack, IcNavForward } from '../res/icons';
import { strings } from '../res/strings';
import { stringsEn } from '../res/strings.en';
import { routes } from '../routes';
import type { AlarmShiftSchedule, AlarmTime } from '../types';
import { formatAlarmDate, formatAlarmTime, getAlarmWeekdays, getShiftTodayIndex, parseAlarmDate } from '../utils';

type NavigationBinding = React.HTMLAttributes<HTMLElement>;

function ScheduleSheet({ title, closeBind, children }: React.PropsWithChildren<{
  title: string;
  closeBind: NavigationBinding;
}>) {
  const s = useAppStrings(strings, stringsEn);
  return (
    <div className="absolute inset-0 z-50">
      <div className="absolute inset-0 bg-black/30" {...closeBind} />
      <div className="absolute inset-x-0 top-10 bottom-0 bg-app-bg rounded-t-[24px] flex flex-col px-5 pt-4 pb-6">
        <div className="flex justify-center pt-1 pb-2" aria-hidden>
          <div className="w-12 h-1 rounded-full bg-gray-300" />
        </div>
        <header className="flex items-center justify-between gap-2 mb-4 shrink-0">
          <button type="button" className="w-10 h-10 grid place-items-center text-black" aria-label={s.back} {...closeBind}>
            <IcNavBack size={26} />
          </button>
          <h2 className="text-[20px] font-medium text-black flex-1 text-center">{title}</h2>
          <div className="w-10 shrink-0" />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto no-scrollbar pb-6" data-scroll-container="clock-schedule" data-scroll-direction="vertical">
          {children}
        </div>
      </div>
    </div>
  );
}

function ShiftBottomDialog({ title, closeBind, confirmBind, children }: React.PropsWithChildren<{
  title: string;
  closeBind: NavigationBinding;
  confirmBind: NavigationBinding;
}>) {
  const s = useAppStrings(strings, stringsEn);
  return (
    <div className="absolute inset-0 z-[60] flex items-end justify-center px-3 pt-3 pb-7">
      <div className="absolute inset-0 bg-black/40" {...closeBind} />
      <div className="relative z-10 w-full bg-app-surface rounded-[28px] px-5 pt-6 pb-5 shadow-2xl">
        <h3 className="text-[18px] font-medium text-black text-center mb-4">{title}</h3>
        {children}
        <div className="flex items-center gap-3 mt-5">
          <button
            type="button"
            className="flex-1 py-3.5 rounded-full bg-black/5 text-black text-[16px] font-medium active:bg-black/10"
            {...closeBind}
          >
            {s.cancel}
          </button>
          <button
            type="button"
            className="flex-1 py-3.5 rounded-full bg-app-primary text-white text-[16px] font-medium active:opacity-90"
            {...confirmBind}
          >
            {s.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

export function CustomRepeatSheet({ days, closeBind, onChange }: {
  days?: number[];
  closeBind: NavigationBinding;
  onChange: (days: number[]) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const selected = new Set(days);
  return (
    <ScheduleSheet title={s.alarm_custom} closeBind={closeBind}>
      <div className="bg-app-surface rounded-2xl overflow-hidden">
        {getAlarmWeekdays(s).map(({ day, label }) => {
          const checked = selected.has(day);
          return (
            <button type="button" key={day} role="checkbox" aria-checked={checked}
              className="w-full flex items-center justify-between px-4 py-5 text-black text-[16px]"
              {...bindTap({ kind: 'action', id: 'clock.alarm.custom.toggleDay' }, { params: { weekday: day }, onTrigger: () => {
                const next = new Set(days);
                if (next.has(day)) next.delete(day);
                else next.add(day);
                onChange([...next].sort());
              } })}>
              {label}
              <span className={`w-6 h-6 grid place-items-center rounded-full ${checked ? 'bg-app-primary text-white' : 'border-2 border-gray-300'}`}>
                {checked && <IcCheck size={15} />}
              </span>
            </button>
          );
        })}
      </div>
    </ScheduleSheet>
  );
}

function ShiftCycleDialog({ initial, closeBind, onSave }: {
  initial: number;
  closeBind: NavigationBinding;
  onSave: (cycle: number) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const [cycle, setCycle] = useState(initial);
  return (
    <ShiftBottomDialog title={s.alarm_shift_cycle} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.cycle.confirm' }, { onTrigger: () => onSave(cycle) })}>
      <div className="flex items-center justify-center py-1" aria-label={s.alarm_shift_cycle}>
        <WheelColumn value={cycle} options={SHIFT_CYCLE_OPTIONS} onChange={setCycle} medium wrap accent pad={false} />
      </div>
    </ShiftBottomDialog>
  );
}

function ShiftDateDialog({ initial, closeBind, onSave }: {
  initial: string;
  closeBind: NavigationBinding;
  onSave: (date: string) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const [date, setDate] = useState(() => parseAlarmDate(initial) ?? getDate());
  const [initialYear] = useState(() => date.getFullYear());
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const lastDay = (y: number, m: number) => fromLocalParts(y, m, 0).getDate();
  const setParts = (y: number, m: number, d: number) => setDate(fromLocalParts(y, m - 1, Math.min(d, lastDay(y, m))));
  return (
    <ShiftBottomDialog title={s.alarm_shift_start} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.start.confirm' }, { onTrigger: () => onSave(formatAlarmDate(date)) })}>
      <div className="flex items-center justify-around py-1">
        <div aria-label={s.alarm_date_year}>
          <WheelColumn value={year} options={Array.from({ length: 201 }, (_, index) => initialYear - 100 + index)} onChange={y => setParts(y, month, day)} accent pad={false} unit={s.alarm_date_year} />
        </div>
        <div aria-label={s.alarm_date_month}>
          <WheelColumn value={month} options={Array.from({ length: 12 }, (_, index) => index + 1)} onChange={m => setParts(year, m, day)} accent pad={false} unit={s.alarm_date_month} />
        </div>
        <div aria-label={s.alarm_date_day}>
          <WheelColumn value={day} options={Array.from({ length: lastDay(year, month) }, (_, index) => index + 1)} onChange={d => setParts(year, month, d)} accent pad={false} unit={s.alarm_date_day} />
        </div>
      </div>
    </ShiftBottomDialog>
  );
}

export function ShiftDayDialog({ index, initial, fallback, closeBind, onSave }: {
  index: number;
  initial: AlarmTime | null;
  fallback: AlarmTime;
  closeBind: NavigationBinding;
  onSave: (time: AlarmTime | null) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const [time, setTime] = useState(initial ?? fallback);
  const [rest, setRest] = useState(initial === null);
  return (
    <ShiftBottomDialog title={s.alarm_shift_day.replace('{day}', String(index + 1))} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.day.confirm' }, { onTrigger: () => onSave(rest ? null : time) })}>
      <div className="flex items-center justify-center gap-8 py-1">
        <div aria-label={s.alarm_hour_label}>
          <WheelColumn value={time.hour} options={ALARM_HOURS} onChange={hour => setTime(current => ({ ...current, hour }))} medium wrap accent unit={s.alarm_hour_label} />
        </div>
        <div aria-label={s.alarm_minute_label}>
          <WheelColumn value={time.minute} options={ALARM_MINUTES} onChange={minute => setTime(current => ({ ...current, minute }))} medium wrap accent unit={s.alarm_minute_label} />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 px-1 pt-4 pb-1 text-black text-[16px]">
        <span>{s.alarm_shift_rest_toggle}</span>
        <Switch value={rest} bind={bindTap({ kind: 'action', id: 'clock.alarm.shift.day.rest.toggle' }, { onTrigger: () => setRest(current => !current) })} />
      </div>
    </ShiftBottomDialog>
  );
}

export function formatShiftDayLabel(index: number, todayIndex: number, s: { alarm_shift_day: string; alarm_shift_day_today: string }): string {
  const template = index === todayIndex ? s.alarm_shift_day_today : s.alarm_shift_day;
  return template.replace('{day}', String(index + 1));
}

export function createDefaultShiftSchedule(time: AlarmTime): AlarmShiftSchedule {
  return {
    startDate: formatAlarmDate(getDate()),
    days: Array.from({ length: DEFAULT_SHIFT_CYCLE }, () => ({ ...time })),
  };
}

export function ShiftRepeatSheet({ schedule, active, time, picker, dayIndex, onChange }: {
  schedule?: AlarmShiftSchedule;
  active: boolean;
  time: AlarmTime;
  picker: string | null;
  dayIndex: number;
  onChange: (schedule: AlarmShiftSchedule) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindBack, bindNav, back } = useClockGestures();
  const closeBind = bindBack();
  const [fallbackSchedule] = useState(() => schedule ?? createDefaultShiftSchedule(time));
  const current = schedule ?? fallbackSchedule;

  // Entering the shift sheet activates shift repeat immediately (matching MIUI/HyperOS,
  // where Back commits directly with no top-right confirm button).
  useEffect(() => {
    if (!active || !schedule) onChange(current);
  }, [active, schedule, current, onChange]);

  const update = (patch: Partial<AlarmShiftSchedule>) => {
    onChange({ ...current, ...patch });
    back();
  };

  const start = parseAlarmDate(current.startDate);
  const todayIndex = getShiftTodayIndex(current, getDate());
  const rowClass = 'w-full flex items-center justify-between gap-3 text-left px-4 py-5 text-black text-[16px]';

  return (
    <>
      <ScheduleSheet title={s.alarm_shift} closeBind={closeBind}>
        <div className="bg-app-surface rounded-2xl overflow-hidden mb-3">
          <button type="button" className={rowClass} {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'cycle' } })}>
            {s.alarm_shift_cycle}
            <span className="flex items-center gap-1.5 text-app-text-muted">{s.alarm_shift_cycle_days.replace('{days}', String(current.days.length))}<IcNavForward size={18} /></span>
          </button>
          <button type="button" className={rowClass} {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'start' } })}>
            {s.alarm_shift_start}
            <span className="flex items-center gap-1.5 text-app-text-muted">{start && formatDateTimeForLocale(start, { year: 'numeric', month: 'long', day: 'numeric' })}<IcNavForward size={18} /></span>
          </button>
        </div>
        <div className="bg-app-surface rounded-2xl overflow-hidden">
          {current.days.map((day, index) => (
            <button type="button" key={index} className={rowClass}
              {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'day', day: String(index) } })}>
              {formatShiftDayLabel(index, todayIndex, s)}
              <span className="flex items-center gap-1.5 text-app-text-muted">{day ? formatAlarmTime(day.hour, day.minute) : s.alarm_shift_rest}<IcNavForward size={18} /></span>
            </button>
          ))}
        </div>
      </ScheduleSheet>

      {picker === 'cycle' && (
        <ShiftCycleDialog
          initial={current.days.length}
          closeBind={closeBind}
          onSave={cycle => update({ days: Array.from({ length: cycle }, (_, index) => index < current.days.length ? current.days[index] : { ...time }) })}
        />
      )}
      {picker === 'start' && (
        <ShiftDateDialog
          initial={current.startDate}
          closeBind={closeBind}
          onSave={startDate => update({ startDate })}
        />
      )}
      {picker === 'day' && Number.isInteger(dayIndex) && dayIndex >= 0 && dayIndex < current.days.length && (
        <ShiftDayDialog
          key={dayIndex}
          index={dayIndex}
          initial={current.days[dayIndex]}
          fallback={time}
          closeBind={closeBind}
          onSave={day => update({ days: current.days.map((entry, index) => index === dayIndex ? day : entry) })}
        />
      )}
    </>
  );
}
