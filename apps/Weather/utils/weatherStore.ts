import { WEATHER_CONFIG, type WeatherCityDefinition, type WeatherSettings } from '../data';
import type { AirQualityForecastDay, WeatherBundle, WeatherDaily } from '../types';
import * as TimeService from '../../../os/TimeService';
import { toLocalDateKey } from './dateFormat';

export type WeatherCity = WeatherCityDefinition;

export type WeatherClock = {
  nowMs: number;
  tzOffsetMinutes: number;
};

export type StoredWeatherBundle = {
  updatedAt: number;
  lonLat: string;
  /**
   * 仅定位页需要：用于城市名展示（主页面与城市管理页保持一致）。
   * 预设/已添加城市一般使用 city.name。
   */
  locationName?: string;
  bundle: WeatherBundle;
  historicalYesterday?: WeatherDaily | null;
  airQualityForecast?: AirQualityForecastDay[];
};

export type WeatherStateV1 = {
  version: 1;
  /** 'located' 表示定位页；其他为 savedCities[].id */
  selectedCityId: string;
  savedCities: WeatherCity[];
  bundlesByCityId: Record<string, StoredWeatherBundle>;
  settings: WeatherSettings;
  /** 城市搜索历史（城市名列表，最新在前） */
  searchHistory?: string[];
  /**
   * 记录本次在 Weather App 中"实际查看/使用"的城市与 bundle 时间戳，
   * 供 bench 判定稳定读取，避免重复调用外部 API 带来的不一致。
   */
  lastAccess?: {
    cityId: string;
    bundleUpdatedAt?: number;
    at: number;
  };
  /** 会话初始化时的模拟时钟锚点，供 device server 唯一一次物化天气快照。 */
  clock?: WeatherClock;
};

export type WeatherState = WeatherStateV1;

const nowMs = () => TimeService.now();

function currentWeatherClock(nowOverride?: number): WeatherClock {
  const d = TimeService.fromTimestamp(nowOverride ?? (TimeService.getBootTime() || TimeService.now()));
  return {
    nowMs: d.getTime(),
    tzOffsetMinutes: -d.getTimezoneOffset(),
  };
}

function normalizeSelectedCityId(state: WeatherStateV1): string {
  const id = String(state.selectedCityId ?? '').trim();
  if (id === 'located') return 'located';
  if (id && state.savedCities.some((c) => c.id === id)) return id;
  return 'located';
}

export function getDefaultWeatherState(nowOverride?: number): WeatherStateV1 {
  return {
    version: 1,
    selectedCityId: WEATHER_CONFIG.defaultSelectedCityId,
    savedCities: [...WEATHER_CONFIG.savedCities],
    bundlesByCityId: {},
    settings: { ...WEATHER_CONFIG.settings },
    clock: currentWeatherClock(nowOverride),
  };
}

export function upsertSavedCity(state: WeatherStateV1, city: WeatherCity): WeatherStateV1 {
  const existsIdx = state.savedCities.findIndex((c) => c.id === city.id);
  const savedCities = [...state.savedCities];
  if (existsIdx >= 0) {
    savedCities[existsIdx] = city;
  } else {
    savedCities.push(city);
  }
  const next: WeatherStateV1 = { ...state, savedCities };
  next.selectedCityId = normalizeSelectedCityId(next);
  return next;
}

export function removeSavedCity(state: WeatherStateV1, cityId: string): WeatherStateV1 {
  const id = String(cityId ?? '').trim();
  if (!id) return state;
  const savedCities = state.savedCities.filter((c) => c.id !== id);
  const bundlesByCityId = { ...state.bundlesByCityId };
  delete bundlesByCityId[id];
  const next: WeatherStateV1 = { ...state, savedCities, bundlesByCityId };
  next.selectedCityId = normalizeSelectedCityId(next);
  return next;
}

export function setSelectedCityId(state: WeatherStateV1, cityId: string): WeatherStateV1 {
  const id = String(cityId ?? '').trim();
  const next: WeatherStateV1 = { ...state, selectedCityId: id };
  next.selectedCityId = normalizeSelectedCityId(next);
  return next;
}

export function setStoredBundle(
  state: WeatherStateV1,
  cityId: string,
  payload: { lonLat: string; bundle: WeatherBundle; locationName?: string; updatedAt?: number }
): WeatherStateV1 {
  const id = String(cityId ?? '').trim();
  const lonLat = String(payload.lonLat ?? '').trim();
  if (!id || !lonLat) return state;
  const previous = state.bundlesByCityId[id];
  const prevEntry = previous?.lonLat === lonLat ? previous : undefined;
  const anchorMs = state.clock?.nowMs ?? nowMs();
  const todayKey = toLocalDateKey(anchorMs);
  const normalizedDaily = payload.bundle.daily.filter((day) => String(day.fxDate ?? '').trim() >= todayKey);
  const entry: StoredWeatherBundle = {
    updatedAt: payload.updatedAt ?? nowMs(),
    lonLat,
    locationName: payload.locationName ?? prevEntry?.locationName,
    bundle: {
      ...payload.bundle,
      daily: normalizedDaily.length > 0 ? normalizedDaily : payload.bundle.daily,
    },
    historicalYesterday: prevEntry?.historicalYesterday,
    airQualityForecast: prevEntry?.airQualityForecast,
  };
  return {
    ...state,
    bundlesByCityId: {
      ...state.bundlesByCityId,
      [id]: entry,
    },
  };
}

export function setHistoricalYesterday(
  state: WeatherStateV1,
  cityId: string,
  historicalYesterday: WeatherDaily | null,
): WeatherStateV1 {
  const id = String(cityId ?? '').trim();
  const prevEntry = state.bundlesByCityId[id];
  if (!id || !prevEntry) return state;
  return {
    ...state,
    bundlesByCityId: {
      ...state.bundlesByCityId,
      [id]: {
        ...prevEntry,
        historicalYesterday,
      },
    },
  };
}

export function isBundleFresh(entry: StoredWeatherBundle | undefined, ttlMs: number): boolean {
  if (!entry) return false;
  const ttl = Math.max(0, Number(ttlMs));
  if (!Number.isFinite(ttl)) return true;
  if (ttl === 0) return false;
  return nowMs() - entry.updatedAt <= ttl;
}

const MAX_SEARCH_HISTORY = 10;

export function addSearchHistory(state: WeatherStateV1, cityName: string): WeatherStateV1 {
  const name = cityName.trim();
  if (!name) return state;
  const prev = state.searchHistory ?? [];
  const filtered = prev.filter((n) => n !== name);
  return { ...state, searchHistory: [name, ...filtered].slice(0, MAX_SEARCH_HISTORY) };
}

export function clearSearchHistory(state: WeatherStateV1): WeatherStateV1 {
  return { ...state, searchHistory: [] };
}

export function setLastAccess(
  state: WeatherStateV1,
  cityId: string,
  bundleUpdatedAt?: number
): WeatherStateV1 {
  return {
    ...state,
    lastAccess: {
      cityId,
      bundleUpdatedAt,
      at: nowMs(),
    },
  };
}
