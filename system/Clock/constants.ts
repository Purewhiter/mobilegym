import { strings } from './res/strings';
import type { WorldCity } from './types';
import citiesData from './data/cities.json';

export const CLOCK_CONSTANTS = {
  alarmSoundLabel: strings.alarm_default_sound,
  cities: citiesData as WorldCity[],
};

export const ALARM_HOURS = Array.from({ length: 24 }, (_, hour) => hour);
export const ALARM_MINUTES = Array.from({ length: 60 }, (_, minute) => minute);
export const SHIFT_CYCLE_OPTIONS = Array.from({ length: 61 }, (_, index) => index + 2);
export const DEFAULT_SHIFT_CYCLE = 4;
