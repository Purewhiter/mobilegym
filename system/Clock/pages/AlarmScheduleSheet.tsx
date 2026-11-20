import React, { useState } from 'react';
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
import { formatAlarmDate, formatAlarmTime, getAlarmWeekdays, parseAlarmDate } from '../utils';

type NavigationBinding = React.HTMLAttributes<HTMLElement>;

function SchedulePanel({ title, closeBind, confirmBind, disabled, children }: React.PropsWithChildren<{
  title: string;
  closeBind: NavigationBinding;
  confirmBind: NavigationBinding;
  disabled?: boolean;
}>) {
  const s = useAppStrings(strings, stringsEn);
  return (
    <div className="absolute inset-0 z-50">
      <div className="absolute inset-0 bg-black/30" {...closeBind} />
      <div className="absolute inset-x-0 top-10 bottom-0 bg-app-bg rounded-t-3xl flex flex-col px-5 pt-5 pb-6">
        <header className="flex items-center justify-between gap-2 mb-4 shrink-0">
          <button type="button" className="w-10 h-10 grid place-items-center text-app-text" aria-label={s.cancel} {...closeBind}>
            <IcNavBack size={24} />
          </button>
          <h2 className="text-[20px] font-medium text-app-text">{title}</h2>
          <button type="button" className="px-2 h-10 text-app-primary font-medium disabled:opacity-40" disabled={disabled} {...confirmBind}>
            {s.alarm_done}
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto no-scrollbar pb-6" data-scroll-container="clock-schedule" data-scroll-direction="vertical">
          {children}
        </div>
      </div>
    </div>
  );
}

export function CustomRepeatSheet({ days, closeBind, onSave }: {
  days?: number[];
  closeBind: NavigationBinding;
  onSave: (days: number[]) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const [selected, setSelected] = useState(() => new Set(days));
  return (
    <SchedulePanel title={s.alarm_custom} closeBind={closeBind} disabled={selected.size === 0}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.custom.confirm' }, { onTrigger: () => onSave([...selected].sort()) })}>
      <div className="bg-app-surface rounded-2xl overflow-hidden">
        {getAlarmWeekdays(s).map(({ day, label }) => (
          <button type="button" key={day} role="checkbox" aria-checked={selected.has(day)}
            className="w-full flex items-center justify-between px-4 py-4 text-app-text text-[16px]"
            {...bindTap({ kind: 'action', id: 'clock.alarm.custom.toggleDay' }, { params: { weekday: day }, onTrigger: () => {
              setSelected(current => {
                const next = new Set(current);
                if (next.has(day)) next.delete(day);
                else next.add(day);
                return next;
              });
            } })}>
            {label}
            <span className={`w-6 h-6 grid place-items-center rounded-full ${selected.has(day) ? 'bg-app-primary text-white' : 'border border-app-text-muted'}`}>
              {selected.has(day) && <IcCheck size={16} />}
            </span>
          </button>
        ))}
      </div>
    </SchedulePanel>
  );
}

function ShiftCyclePicker({ initial, closeBind, onSave }: {
  initial: number;
  closeBind: NavigationBinding;
  onSave: (cycle: number) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap } = useClockGestures();
  const [cycle, setCycle] = useState(initial);
  return (
    <SchedulePanel title={s.alarm_shift_cycle} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.cycle.confirm' }, { onTrigger: () => onSave(cycle) })}>
      <div className="rounded-2xl bg-app-surface flex flex-col items-center py-4">
        <WheelColumn value={cycle} options={SHIFT_CYCLE_OPTIONS} onChange={setCycle} medium wrap />
        <span className="text-app-text-muted">{s.alarm_shift_cycle_days.replace('{days}', String(cycle))}</span>
      </div>
    </SchedulePanel>
  );
}

function ShiftDatePicker({ initial, closeBind, onSave }: {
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
    <SchedulePanel title={s.alarm_shift_start} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.start.confirm' }, { onTrigger: () => onSave(formatAlarmDate(date)) })}>
      <div className="rounded-2xl bg-app-surface flex items-center justify-around py-4">
        <div className="text-center text-app-text-muted" aria-label={s.alarm_date_year}>
          {s.alarm_date_year}
          <WheelColumn value={year} options={Array.from({ length: 201 }, (_, index) => initialYear - 100 + index)} onChange={y => setParts(y, month, day)} />
        </div>
        <div className="text-center text-app-text-muted" aria-label={s.alarm_date_month}>
          {s.alarm_date_month}
          <WheelColumn value={month} options={Array.from({ length: 12 }, (_, index) => index + 1)} onChange={m => setParts(year, m, day)} />
        </div>
        <div className="text-center text-app-text-muted" aria-label={s.alarm_date_day}>
          {s.alarm_date_day}
          <WheelColumn value={day} options={Array.from({ length: lastDay(year, month) }, (_, index) => index + 1)} onChange={d => setParts(year, month, d)} />
        </div>
      </div>
    </SchedulePanel>
  );
}

function ShiftDayPicker({ index, initial, fallback, closeBind, onSave }: {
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
    <SchedulePanel title={s.alarm_shift_day.replace('{day}', String(index + 1))} closeBind={closeBind}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.day.confirm' }, { onTrigger: () => onSave(rest ? null : time) })}>
      <div className="rounded-2xl bg-app-surface overflow-hidden">
        {!rest && <div className="flex items-center justify-center gap-6 py-3">
          <div className="text-center text-app-text-muted" aria-label={s.alarm_hour_label}>
            {s.alarm_hour_label}
            <WheelColumn value={time.hour} options={ALARM_HOURS} onChange={hour => setTime(current => ({ ...current, hour }))} medium wrap />
          </div>
          <div className="text-center text-app-text-muted" aria-label={s.alarm_minute_label}>
            {s.alarm_minute_label}
            <WheelColumn value={time.minute} options={ALARM_MINUTES} onChange={minute => setTime(current => ({ ...current, minute }))} medium wrap />
          </div>
        </div>}
        <div className="flex items-center justify-between gap-2 px-4 py-4 text-app-text">
          <span>{s.alarm_shift_rest_toggle}</span>
          <Switch value={rest} bind={bindTap({ kind: 'action', id: 'clock.alarm.shift.day.rest.toggle' }, { onTrigger: () => setRest(current => !current) })} />
        </div>
      </div>
    </SchedulePanel>
  );
}

export function ShiftRepeatSheet({ schedule, time, picker, dayIndex, onSave }: {
  schedule?: AlarmShiftSchedule;
  time: AlarmTime;
  picker: string | null;
  dayIndex: number;
  onSave: (schedule: AlarmShiftSchedule) => void;
}) {
  const s = useAppStrings(strings, stringsEn);
  const { bindBack, bindNav, bindTap, back } = useClockGestures();
  const closeBind = bindBack();
  const [draft, setDraft] = useState(() => schedule ?? {
    startDate: formatAlarmDate(getDate()),
    days: Array.from({ length: DEFAULT_SHIFT_CYCLE }, () => ({ ...time })),
  });
  const update = (patch: Partial<AlarmShiftSchedule>) => {
    setDraft(current => ({ ...current, ...patch }));
    back();
  };

  if (picker === 'cycle') return <ShiftCyclePicker initial={draft.days.length} closeBind={closeBind}
    onSave={cycle => update({ days: Array.from({ length: cycle }, (_, index) => index < draft.days.length ? draft.days[index] : { ...time }) })} />;
  if (picker === 'start') return <ShiftDatePicker initial={draft.startDate} closeBind={closeBind}
    onSave={startDate => update({ startDate })} />;
  if (picker === 'day' && Number.isInteger(dayIndex) && dayIndex >= 0 && dayIndex < draft.days.length) {
    return <ShiftDayPicker key={dayIndex} index={dayIndex} initial={draft.days[dayIndex]} fallback={time} closeBind={closeBind}
      onSave={day => update({ days: draft.days.map((entry, index) => index === dayIndex ? day : entry) })} />;
  }

  const start = parseAlarmDate(draft.startDate);
  const rowClass = 'w-full flex items-center justify-between gap-3 text-left px-4 py-4 text-app-text text-[16px]';
  return (
    <SchedulePanel title={s.alarm_shift} closeBind={closeBind} disabled={!draft.days.some(Boolean) || !start}
      confirmBind={bindTap({ kind: 'action', id: 'clock.alarm.shift.confirm' }, { onTrigger: () => onSave(draft) })}>
      <div className="bg-app-surface rounded-2xl overflow-hidden mb-3">
        <button type="button" className={rowClass} {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'cycle' } })}>
          {s.alarm_shift_cycle}
          <span className="flex items-center gap-2 text-app-text-muted">{s.alarm_shift_cycle_days.replace('{days}', String(draft.days.length))}<IcNavForward size={18} /></span>
        </button>
        <button type="button" className={rowClass} {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'start' } })}>
          {s.alarm_shift_start}
          <span className="flex items-center gap-2 text-app-text-muted">{start && formatDateTimeForLocale(start, { year: 'numeric', month: 'long', day: 'numeric' })}<IcNavForward size={18} /></span>
        </button>
      </div>
      <div className="bg-app-surface rounded-2xl overflow-hidden">
        {draft.days.map((day, index) => (
          <button type="button" key={index} className={rowClass}
            {...bindNav(routes.alarm, { search: { sheet: 'shift', shiftPicker: 'day', day: String(index) } })}>
            {s.alarm_shift_day.replace('{day}', String(index + 1))}
            <span className="flex items-center gap-2 text-app-text-muted">{day ? formatAlarmTime(day.hour, day.minute) : s.alarm_shift_rest}<IcNavForward size={18} /></span>
          </button>
        ))}
      </div>
    </SchedulePanel>
  );
}
