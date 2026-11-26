/**
 * 离线路线快照：DeviceServer catalog（routes.json）+ 单 episode 内存增量；起终点需在快照区域内匹配。
 */
import { DeviceClient } from '../../../os/device/DeviceClient';
import type { Locale } from '../../../os/locale';
import type { OfflineRoutePayloadRaw, ResolveRouteQueryResult } from '../device';
import { queryMapDevice } from './offlinePlaceStore';

/** 内部双语文本对 */
type BiText = { zh: string; en: string };

function pickText(field: string | BiText | undefined | null, locale: Locale): string {
  if (!field) return '';
  if (typeof field === 'string') return field;
  return locale === 'en' ? (field.en || field.zh || '') : (field.zh || field.en || '');
}

/** 消费方看到的纯 string 路线结果 */
export type OfflineRoutePayload = {
  mode: string;
  duration: string;
  distance: string;
  distance_meters: number;
  duration_seconds: number;
  encodedPolyline: string | null;
  endLocation: { lat: number; lng: number } | null;
  routeLabels?: string[];
  steps: Array<{
    instruction: string;
    distance: string;
    distanceMeters: number;
    maneuver?: string;
  }>;
};

export type RouteTravelModeLike =
  | google.maps.TravelMode
  | 'DRIVING'
  | 'WALKING'
  | 'TRANSIT'
  | 'BICYCLING';

function resolveRoutePayload(raw: OfflineRoutePayloadRaw, locale: Locale): OfflineRoutePayload {
  return {
    mode: raw.mode,
    duration: pickText(raw.duration, locale),
    distance: pickText(raw.distance, locale),
    distance_meters: raw.distance_meters,
    duration_seconds: raw.duration_seconds,
    encodedPolyline: raw.encodedPolyline,
    endLocation: raw.endLocation,
    routeLabels: raw.routeLabels,
    steps: (raw.steps || []).map((s) => ({
      instruction: pickText(s.instruction, locale),
      distance: pickText(s.distance, locale),
      distanceMeters: s.distanceMeters,
      maneuver: s.maneuver,
    })),
  };
}

let routeCache: { generation: number; routes: Record<string, OfflineRoutePayloadRaw> } = {
  generation: -1,
  routes: {},
};

function readRouteCache(): Record<string, OfflineRoutePayloadRaw> {
  const gen = DeviceClient.generation();
  if (routeCache.generation !== gen) {
    routeCache = { generation: gen, routes: {} };
  }
  return routeCache.routes;
}

/** Reset the per-episode in-memory route cache (also clears automatically on session reset). */
export function resetOfflineRouteCache(): void {
  routeCache = { generation: DeviceClient.generation(), routes: {} };
}

export function cacheRouteByKey(routeKey: string, payload: OfflineRoutePayload) {
  const prev = readRouteCache();
  prev[routeKey] = payload;
}

function travelModeToRouteKey(mode: RouteTravelModeLike): 'WALKING' | 'DRIVING' | null {
  const normalized = String(mode).toUpperCase();
  if (normalized === 'WALKING') return 'WALKING';
  if (normalized === 'DRIVING') return 'DRIVING';
  return null;
}

/**
 * 若起点在快照中心 200m 内且能匹配终点 POI，用 current>destId>MODE；
 * 否则若起终点均能匹配 POI，用 originId>destId>MODE。
 * locale 参数控制返回结果中 duration/distance/steps 的语言。
 */
export async function getOfflineRoutePayload(options: {
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  travelMode: RouteTravelModeLike;
  locale: Locale;
}): Promise<OfflineRoutePayload | null> {
  const { origin, destination, travelMode, locale } = options;
  const modeKey = travelModeToRouteKey(travelMode);
  if (!modeKey) return null;

  const resolved = await queryMapDevice<ResolveRouteQueryResult | null>('resolveRoute', {
    origin,
    destination,
    mode: modeKey,
  }).catch(() => null);
  if (!resolved) return null;

  const cache = readRouteCache();

  if (resolved.originNearSnap && resolved.currentKey) {
    const raw = cache[resolved.currentKey] ?? resolved.currentRoute ?? null;
    if (raw) return resolveRoutePayload(raw, locale);
  }

  if (resolved.pairKey) {
    const raw = cache[resolved.pairKey] ?? resolved.pairRoute ?? null;
    if (raw) return resolveRoutePayload(raw, locale);
  }

  return null;
}

export function makePointPairRouteCacheKey(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  mode: RouteTravelModeLike,
): string | null {
  const modeKey = travelModeToRouteKey(mode);
  if (!modeKey) return null;
  return `pt:${origin.lat.toFixed(6)},${origin.lng.toFixed(6)}>${destination.lat.toFixed(6)},${destination.lng.toFixed(6)}>${modeKey}`;
}
