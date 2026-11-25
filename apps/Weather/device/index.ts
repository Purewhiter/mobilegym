/**
 * Weather on the device server.
 *
 * The offline QWeather snapshot (`data/weatherBundles.json`, ~300KB) is loaded
 * once per server process and shared across all sessions. Materializing raw
 * snapshot dates and diurnal hourly slots against the session's simulated clock
 * happens in one place here, with per-session `bundlesByCityId` overrides layered
 * on top, so initial snapshots, UI pages, reloads, and Python `DeviceView`
 * judges all read the exact same weather facts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog } from '../../../device/engine';
import { localMinute } from '../../../device/clock';
import defaults from '../data/defaults.json';
import { WEATHER_CONSTANTS } from '../constants';
import type {
  AirQualityForecastDay,
  WeatherBundle,
  WeatherCityDefinition,
  WeatherDaily,
  WeatherHourly,
  WeatherLibrary,
  WeatherLibraryEntry,
  WeatherSettings,
} from '../types';
import type { StoredWeatherBundle, WeatherClock, WeatherState } from '../utils/weatherStore';

type WeatherDeviceState = WeatherState;

export interface ResolvedWeatherEntry {
  cityId: string;
  lonLat: string;
  locationName?: string;
  bundle: WeatherBundle;
  historicalYesterday?: WeatherDaily | null;
  airQualityForecast?: AirQualityForecastDay[];
}

const WEATHER_STATE_KEYS = [
  'version',
  'selectedCityId',
  'savedCities',
  'bundlesByCityId',
  'settings',
  'searchHistory',
  'lastAccess',
  'clock',
] as const satisfies readonly (keyof WeatherDeviceState)[];

const ALLOWED_IMPORT_KEYS = new Set<string>([...WEATHER_STATE_KEYS, 'weatherLibrary']);

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
const DEFAULT_CLOCK: WeatherClock = {
  // Offline catalog date for legacy snapshots saved before the session clock existed.
  nowMs: 1_774_497_600_000,
  tzOffsetMinutes: 480,
};

const pad2 = (n: number) => String(n).padStart(2, '0');

function formatOffset(tzOffsetMinutes: number): string {
  const sign = tzOffsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.trunc(tzOffsetMinutes));
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatLocalDate(tsMs: number, tzOffsetMinutes: number): string {
  return localMinute(tsMs, tzOffsetMinutes).slice(0, 10);
}

function formatLocalIsoMinute(tsMs: number, tzOffsetMinutes: number): string {
  return localMinute(tsMs, tzOffsetMinutes) + formatOffset(tzOffsetMinutes);
}

function extractHourOfDay(fxTime: string): number | null {
  const m = /T(\d{2}):\d{2}/.exec(String(fxTime || ''));
  if (!m) return null;
  const h = Number(m[1]);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : null;
}

function materializeCatalogBundle(raw: WeatherBundle, clock: WeatherClock): WeatherBundle {
  const { nowMs, tzOffsetMinutes } = clock;
  const today = formatLocalDate(nowMs, tzOffsetMinutes);
  const nowStr = formatLocalIsoMinute(nowMs, tzOffsetMinutes);
  const offsetMs = tzOffsetMinutes * MIN_MS;
  const hBase = Math.floor((nowMs + offsetMs) / HOUR_MS) * HOUR_MS - offsetMs;

  const byHour = new Map<number, WeatherHourly>();
  for (const item of raw.hourly ?? []) {
    const h = extractHourOfDay(item.fxTime);
    if (h !== null && !byHour.has(h)) byHour.set(h, item);
  }

  return {
    now: { ...raw.now, obsTime: nowStr },
    daily: (raw.daily ?? []).map((day, i) => ({
      ...day,
      fxDate: formatLocalDate(nowMs + i * DAY_MS, tzOffsetMinutes),
    })),
    hourly: (raw.hourly ?? []).map((fallback, i) => {
      const slotTs = hBase + i * HOUR_MS;
      const slotHour = (Math.floor((slotTs + offsetMs) / HOUR_MS) % 24 + 24) % 24;
      const source = byHour.get(slotHour) ?? fallback;
      return {
        ...source,
        fxTime: formatLocalIsoMinute(slotTs, tzOffsetMinutes),
      };
    }),
    indices: (raw.indices ?? []).map((idx) => ({ ...idx, date: today })),
    warnings: (raw.warnings ?? []).map((w) => ({
      ...w,
      pubTime: nowStr,
      startTime: w.startTime ? nowStr : '',
      endTime: w.endTime ? formatLocalIsoMinute(nowMs + DAY_MS, tzOffsetMinutes) : '',
    })),
    airQuality: raw.airQuality ? { ...raw.airQuality, pubTime: nowStr } : null,
    minutely: raw.minutely
      ? {
          summary: raw.minutely.summary,
          minutely: raw.minutely.minutely.map((m, i) => ({
            ...m,
            fxTime: formatLocalIsoMinute(nowMs + i * 5 * MIN_MS, tzOffsetMinutes),
          })),
        }
      : null,
  };
}

function materializeCatalogHistorical(
  raw: WeatherDaily | null | undefined,
  clock: WeatherClock,
): WeatherDaily | null {
  if (!raw) return null;
  return { ...raw, fxDate: formatLocalDate(clock.nowMs - DAY_MS, clock.tzOffsetMinutes) };
}

function materializeCatalogAirForecast(
  raw: AirQualityForecastDay[] | undefined,
  clock: WeatherClock,
): AirQualityForecastDay[] | undefined {
  if (!raw) return undefined;
  return raw.map((day, i) => {
    const dateKey = formatLocalDate(clock.nowMs + i * DAY_MS, clock.tzOffsetMinutes);
    const offset = formatOffset(clock.tzOffsetMinutes);
    return {
      ...day,
      forecastStartTime: `${dateKey}T00:00:00${offset}`,
      forecastEndTime: `${dateKey}T23:59:59${offset}`,
    };
  });
}

function coordsClose(a: string, b: string): boolean {
  const [aLon, aLat] = a.split(',').map(Number);
  const [bLon, bLat] = b.split(',').map(Number);
  if (!Number.isFinite(aLon) || !Number.isFinite(aLat) || !Number.isFinite(bLon) || !Number.isFinite(bLat)) {
    return false;
  }
  return Math.abs(aLon - bLon) < 0.01 && Math.abs(aLat - bLat) < 0.01;
}

function deepMergePlain<T>(base: T, override: unknown): T {
  if (override === undefined) return base;
  if (override === null || typeof override !== 'object' || Array.isArray(override)) {
    return override as T;
  }
  if (base === null || base === undefined || typeof base !== 'object' || Array.isArray(base)) {
    return override as T;
  }
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    if (v !== undefined) {
      result[k] = deepMergePlain(result[k], v);
    }
  }
  return result as T;
}

type Ctx = AppContext<WeatherDeviceState>;

const catalogLibrary = (catalog: Catalog) => catalog.extras.library as WeatherLibrary;

function findCatalogEntry(
  library: WeatherLibrary,
  cityId?: string,
  lonLat?: string,
): { key: string; entry: WeatherLibraryEntry } | null {
  const normId = String(cityId ?? '').trim();
  const normCoords = String(lonLat ?? '').trim();

  if (normId && normId !== 'located' && library[normId]) {
    return { key: normId, entry: library[normId] };
  }
  if (normCoords) {
    for (const [key, entry] of Object.entries(library)) {
      if (entry.lonLat === normCoords || coordsClose(entry.lonLat, normCoords)) {
        return { key, entry };
      }
    }
  }
  if (!normCoords && normId === 'located' && library.located) {
    return { key: 'located', entry: library.located };
  }
  return null;
}

function resolveWeatherEntry(
  ctx: Ctx,
  opts: { cityId?: string; lonLat?: string; clock: WeatherClock },
): ResolvedWeatherEntry | null {
  const library = catalogLibrary(ctx.catalog);
  const reqCityId = String(opts.cityId ?? '').trim();
  const reqLonLat = String(opts.lonLat ?? '').trim();

  const overrides = ctx.state.bundlesByCityId;
  const stored = overrides[reqCityId];
  const coordinates = reqLonLat || stored?.lonLat;
  const catalogMatch = findCatalogEntry(library, reqCityId, coordinates);
  const matchesCoords = (entry: StoredWeatherBundle) =>
    Boolean(coordinates && entry.lonLat && coordsClose(entry.lonLat, coordinates));
  // A GPS lookup can move independently of the last cached 'located' entry.
  const useStored = stored && (reqCityId !== 'located' || !reqLonLat || !stored.lonLat || matchesCoords(stored));
  let sessionOverride: StoredWeatherBundle | undefined = useStored ? stored : undefined;
  if (!sessionOverride && catalogMatch) sessionOverride = overrides[catalogMatch.key];
  if (!sessionOverride && (!reqCityId || reqCityId === 'located')) {
    sessionOverride = Object.values(overrides).find(matchesCoords);
  }
  const effectiveLonLat = coordinates || sessionOverride?.lonLat;

  const materializedCatalog: ResolvedWeatherEntry | null = catalogMatch?.entry.bundle
    ? {
        cityId: reqCityId || catalogMatch.key,
        lonLat: effectiveLonLat || catalogMatch.entry.lonLat,
        locationName: catalogMatch.entry.locationName,
        bundle: materializeCatalogBundle(catalogMatch.entry.bundle, opts.clock),
        historicalYesterday: materializeCatalogHistorical(catalogMatch.entry.historicalYesterday, opts.clock),
        airQualityForecast: materializeCatalogAirForecast(catalogMatch.entry.airQualityForecast, opts.clock),
      }
    : null;

  if (!sessionOverride) {
    return materializedCatalog;
  }

  if (!materializedCatalog) {
    if (!sessionOverride.bundle) return null;
    return {
      cityId: reqCityId || 'located',
      lonLat: sessionOverride.lonLat || reqLonLat,
      locationName: sessionOverride.locationName,
      bundle: sessionOverride.bundle,
      historicalYesterday: sessionOverride.historicalYesterday ?? null,
      airQualityForecast: sessionOverride.airQualityForecast,
    };
  }

  return deepMergePlain(materializedCatalog, sessionOverride);
}

function buildDefaultState(): WeatherDeviceState {
  return {
    version: 1,
    selectedCityId: WEATHER_CONSTANTS.defaultSelectedCityId,
    savedCities: (defaults.savedCities as WeatherCityDefinition[]).map((c) => ({ ...c })),
    bundlesByCityId: {},
    settings: { ...(defaults.settings as WeatherSettings) },
  };
}

function validateAndImportState(raw: unknown): WeatherDeviceState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DeviceError(400, 'weather state must be an object');
  }
  const source = raw as Record<string, unknown>;
  const unknown = Object.keys(source).filter((k) => !ALLOWED_IMPORT_KEYS.has(k));
  if (unknown.length > 0) {
    throw new DeviceError(400, `weather state has unsupported key(s): ${unknown.join(', ')}`);
  }

  const base = buildDefaultState();
  const importedBundles: Record<string, StoredWeatherBundle> = {};

  if (source.weatherLibrary && typeof source.weatherLibrary === 'object' && !Array.isArray(source.weatherLibrary)) {
    for (const [key, val] of Object.entries(source.weatherLibrary as WeatherLibrary)) {
      if (val && typeof val === 'object' && val.bundle) {
        importedBundles[key] = {
          updatedAt: 0,
          lonLat: String(val.lonLat ?? ''),
          locationName: val.locationName,
          bundle: val.bundle,
          historicalYesterday: val.historicalYesterday,
          airQualityForecast: val.airQualityForecast,
        };
      }
    }
  }

  if (source.bundlesByCityId && typeof source.bundlesByCityId === 'object' && !Array.isArray(source.bundlesByCityId)) {
    for (const [key, val] of Object.entries(source.bundlesByCityId as Record<string, StoredWeatherBundle>)) {
      if (val && typeof val === 'object') {
        importedBundles[key] = importedBundles[key] ? deepMergePlain(importedBundles[key], val) : val;
      }
    }
  }

  const next: WeatherDeviceState = {
    version: 1,
    selectedCityId: typeof source.selectedCityId === 'string' && source.selectedCityId.trim()
      ? source.selectedCityId.trim()
      : base.selectedCityId,
    savedCities: Array.isArray(source.savedCities)
      ? (source.savedCities as WeatherCityDefinition[])
      : base.savedCities,
    bundlesByCityId: importedBundles,
    settings: source.settings && typeof source.settings === 'object' && !Array.isArray(source.settings)
      ? { ...base.settings, ...(source.settings as Partial<WeatherSettings>) }
      : base.settings,
  };
  if (Array.isArray(source.searchHistory)) next.searchHistory = source.searchHistory.map(String);
  if (source.lastAccess && typeof source.lastAccess === 'object') {
    next.lastAccess = source.lastAccess as WeatherDeviceState['lastAccess'];
  }
  if (source.clock && typeof source.clock === 'object') {
    const c = source.clock as Partial<WeatherClock>;
    if (typeof c.nowMs === 'number' && Number.isFinite(c.nowMs)) {
      next.clock = {
        nowMs: c.nowMs,
        tzOffsetMinutes: typeof c.tzOffsetMinutes === 'number' && Number.isFinite(c.tzOffsetMinutes)
          ? c.tzOffsetMinutes
          : 480,
      };
    }
  }
  return next;
}

function queryEntry(ctx: Ctx, args: Record<string, unknown>): ResolvedWeatherEntry | null {
  return resolveWeatherEntry(ctx, {
    cityId: typeof args.cityId === 'string' ? args.cityId : undefined,
    lonLat: typeof args.lonLat === 'string' ? args.lonLat : undefined,
    clock: ctx.state.clock ?? DEFAULT_CLOCK,
  });
}

export function createWeatherModule(): AppModule<WeatherDeviceState> {
  return {
    appId: 'weather',
    loadCatalog(root) {
      const library = JSON.parse(
        readFileSync(join(root, 'apps', 'Weather', 'data', 'weatherBundles.json'), 'utf8'),
      ) as WeatherLibrary;
      return { collections: new Map(), extras: { library } };
    },
    materialize() {},
    exportState: (ctx) => ctx.state,
    importState: validateAndImportState,
    commands: {
      __replace(ctx, [state], { now }) {
        const imported = validateAndImportState(state);
        if (!imported.clock) {
          imported.clock = ctx.state.clock ?? { nowMs: now, tzOffsetMinutes: 480 };
        }
        ctx.state = imported;
      },
    },
    queries: {
      entry: queryEntry,
      entries(ctx, args) {
        const clock = ctx.state.clock ?? DEFAULT_CLOCK;
        const library = catalogLibrary(ctx.catalog);
        const requestedIds = Array.isArray(args.cityIds)
          ? args.cityIds.map(String)
          : Array.from(
              new Set<string>([
                'located',
                ...Object.keys(library),
                ...(ctx.state.savedCities ?? []).map((c) => c.id),
                ...Object.keys(ctx.state.bundlesByCityId ?? {}),
              ]),
            );
        const out: Record<string, ResolvedWeatherEntry> = {};
        for (const id of requestedIds) {
          const saved = ctx.state.savedCities?.find((c) => c.id === id);
          const lonLat = saved ? `${saved.lon},${saved.lat}` : undefined;
          const resolved = resolveWeatherEntry(ctx, { cityId: id, lonLat, clock });
          if (resolved) out[id] = resolved;
        }
        return out;
      },
      airForecast: (ctx, args) => queryEntry(ctx, args)?.airQualityForecast ?? null,
      historical: (ctx, args) => queryEntry(ctx, args)?.historicalYesterday ?? null,
      locationName: (ctx, args) => queryEntry(ctx, args)?.locationName ?? null,
    },
  };
}
