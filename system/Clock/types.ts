export type AlarmRepeat = 'once' | 'daily' | 'workday' | 'holiday' | 'weekday' | 'custom' | 'shift';
export type AlarmPresetRepeat = Exclude<AlarmRepeat, 'custom' | 'shift'>;

export interface AlarmTime {
  hour: number;
  minute: number;
}

export interface AlarmShiftSchedule {
  /** Local calendar date (YYYY-MM-DD) for the first day of the cycle. */
  startDate: string;
  /** One entry per day of the cycle. A null entry is a rest day. */
  days: (AlarmTime | null)[];
}

export interface Alarm extends AlarmTime {
  id: string;
  enabled: boolean;
  repeat: AlarmRepeat;
  /** Date.getDay() values, from Sunday (0) to Saturday (6). */
  daysOfWeek?: number[];
  shift?: AlarmShiftSchedule;
  note?: string;
  /** 响铃时振动，默认 true */
  vibrate: boolean;
  /** 响铃后删除此闹钟，默认 false */
  autoDelete: boolean;
}

export interface WorldCity {
  id: string;
  name: string;
  country: string;
  gmtOffsetMinutes: number;
}

