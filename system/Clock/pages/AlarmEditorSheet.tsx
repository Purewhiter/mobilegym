import React, { useRef, useState } from 'react';
import type { Alarm } from '../types';
import { strings } from '../res/strings';
import { stringsEn } from '../res/strings.en';
import { useAppStrings } from '../../../os/useAppStrings';
import { useClockDate } from '../../../os/useSystemTime';
import { ALARM_HOURS, ALARM_MINUTES } from '../constants';
import { CLOCK_CONFIG } from '../data';
import { IcClose, IcCheck, IcNavForward } from '../res/icons';
import { Switch } from '../components/Switch';
import { WheelColumn } from '../components/WheelColumn';
import { useClockGestures } from '../hooks/useClockGestures';
import { routes } from '../routes';
import { formatAlarmTime, formatCountdownText, getAlarmRepeatSummary, getNextTrigger, getShiftTodayIndex } from '../utils';
import { formatShiftDayLabel } from './AlarmScheduleSheet';

export const AlarmEditorSheet: React.FC<{
  alarm: Alarm;
  isEdit?: boolean;
  onClose: () => void;
  /** System back for the backdrop and close button (onClose stays for drag-dismiss). */
  closeBind: React.HTMLAttributes<HTMLElement>;
  onChange: (changes: Partial<Alarm>) => void;
  onSave: (alarm: Alarm) => void;
  repeatBind: React.HTMLAttributes<HTMLElement>;
}> = ({ alarm, isEdit = false, onClose, closeBind, onChange, onSave, repeatBind }) => {
  const s = useAppStrings(strings, stringsEn);
  const { bindTap, bindNav } = useClockGestures();
  const now = useClockDate();
  const trigger = getNextTrigger(alarm, now);
  const countdownText = formatCountdownText(trigger, now.getTime(), s);
  const shift = alarm.repeat === 'shift' ? alarm.shift : undefined;
  const shiftTodayIndex = shift ? getShiftTodayIndex(shift, now) : -1;

  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef({ startY: 0 });
  const barRef = useRef<HTMLDivElement>(null);
  const DISMISS_THRESHOLD = 120;

  const handlePointerDown = (e: React.PointerEvent) => {
    dragRef.current.startY = e.clientY;
    setIsDragging(true);
    barRef.current?.setPointerCapture(e.pointerId);
  };
  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging) return;
    const dy = e.clientY - dragRef.current.startY;
    const maxOffset = typeof window !== 'undefined' ? window.innerHeight : 1000;
    if (dy > 0) setDragOffset(Math.min(dy, maxOffset));
  };
  const handlePointerUp = (e: React.PointerEvent) => {
    barRef.current?.releasePointerCapture(e.pointerId);
    setIsDragging(false);
    if (dragOffset >= DISMISS_THRESHOLD) {
      onClose();
    } else {
      setDragOffset(0);
    }
  };

  return (
    <div className="absolute inset-0 z-40">
      <div className="absolute inset-0 bg-black/30" {...closeBind} />
      <div
        className="absolute top-10 left-0 right-0 bottom-0 bg-app-bg rounded-t-[24px] px-5 pt-4 pb-6 flex flex-col"
        style={{ transform: `translateY(${dragOffset}px)`, transition: !isDragging ? 'transform var(--app-duration-short) var(--app-easing-decelerate)' : undefined }}
        onPointerMove={handlePointerMove}
        onPointerLeave={e => e.buttons === 0 && handlePointerUp(e)}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div
          ref={barRef}
          className="flex justify-center pt-2 pb-3 cursor-grab active:cursor-grabbing touch-none"
          onPointerDown={handlePointerDown}
        >
          <div className="w-16 h-1 rounded-full bg-gray-300 -mt-4" aria-hidden />
        </div>
        <div className="flex items-center justify-between mb-4">
          <button className="w-10 h-10 flex items-center justify-center text-app-text-muted shrink-0" {...closeBind}>
            <IcClose size={26} />
          </button>
          <div className="flex flex-col items-center gap-0.5 min-w-0 flex-1 px-2">
            <span className="text-[20px] font-medium">{isEdit ? s.alarm_edit_title : s.alarm_add_title}</span>
            <span className="text-[16px] text-app-text-muted">{countdownText}</span>
          </div>
          <button
            className="w-10 h-10 flex items-center justify-center text-black shrink-0"
            aria-label={s.alarm_done}
            disabled={trigger === null}
            {...bindTap({ kind: 'action', id: 'clock.alarm.save' }, {
              onTrigger: () => onSave(alarm),
            })}
          >
            <IcCheck size={26} />
          </button>
        </div>
        {alarm.repeat !== 'shift' && <div className="shrink-0 flex items-center justify-center gap-6 pt-2">
          <div className="flex flex-col items-center">
            <span className="text-[16px] text-app-text-muted mb-2">{s.alarm_hour_label}</span>
            <WheelColumn value={alarm.hour} options={ALARM_HOURS} onChange={hour => onChange({ hour })} medium wrap />
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[16px] text-app-text-muted mb-2">{s.alarm_minute_label}</span>
            <WheelColumn value={alarm.minute} options={ALARM_MINUTES} onChange={minute => onChange({ minute })} medium wrap />
          </div>
        </div>}
        <div data-scroll-container="clock-alarm-editor" data-scroll-direction="vertical" className={`flex-1 min-h-0 overflow-y-auto no-scrollbar ${shift ? 'pt-2' : 'pt-6'}`}>
          {shift && (
            <div className="bg-app-surface rounded-2xl overflow-hidden mb-3">
              {shift.days.map((day, index) => (
                <button
                  type="button"
                  key={index}
                  className="w-full px-4 py-5 flex items-center justify-between text-left"
                  {...bindNav(routes.alarm, { search: { sheet: 'editor', shiftPicker: 'day', day: String(index) } })}
                >
                  <span className="text-[16px] text-black">{formatShiftDayLabel(index, shiftTodayIndex, s)}</span>
                  <span className="flex items-center gap-1.5 text-app-text-muted text-[16px]">
                    {day ? formatAlarmTime(day.hour, day.minute) : s.alarm_shift_rest}
                    <IcNavForward size={18} />
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className="bg-app-surface rounded-2xl overflow-hidden mb-3">
            <div className="px-4 py-5 flex items-center justify-between">
              <span className="text-[16px] text-black">{s.alarm_ringtone}</span>
              <span className="text-[16px] text-app-text-muted">{CLOCK_CONFIG.alarmSoundLabel}</span>
            </div>
            <button
              {...repeatBind}
              className="w-full px-4 py-5 flex items-center justify-between text-left"
            >
              <span className="text-[16px] text-black">{s.alarm_repeat}</span>
              <div className="flex items-center gap-2 text-gray-400 text-[16px]">
                <span>{getAlarmRepeatSummary(alarm, s)}</span>
                <IcNavForward size={18} />
              </div>
            </button>
            <div className="px-4 py-5 flex items-center justify-between">
              <span className="text-[16px] text-black">{s.alarm_vibrate}</span>
              <Switch
                value={alarm.vibrate ?? true}
                bind={bindTap({ kind: 'action', id: 'clock.alarm.vibrate.toggle' }, { onTrigger: () => onChange({ vibrate: !(alarm.vibrate ?? true) }) })}
              />
            </div>
            {alarm.repeat !== 'custom' && alarm.repeat !== 'shift' && <div className="px-4 py-5 flex items-center justify-between">
              <span className="text-[16px] text-black">{s.alarm_auto_delete}</span>
              <Switch
                value={alarm.autoDelete ?? false}
                bind={bindTap({ kind: 'action', id: 'clock.alarm.autoDelete.toggle' }, { onTrigger: () => onChange({ autoDelete: !alarm.autoDelete }) })}
              />
            </div>}
          </div>
          <div className="bg-app-surface rounded-2xl px-4 py-5 flex items-center justify-between">
            <span className="text-[16px] text-black">{s.alarm_note}</span>
            <input
              value={alarm.note ?? ''}
              onChange={e => onChange({ note: e.target.value })}
              placeholder={s.alarm_note_placeholder}
              className="bg-transparent text-right text-[16px] text-app-text-muted placeholder:text-gray-300 outline-none w-40"
            />
          </div>
          <div className="h-16" aria-hidden />
        </div>
      </div>
    </div>
  );
};
