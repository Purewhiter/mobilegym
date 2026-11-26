/**
 * 离线 POI：查询顺序为 **单 episode 内存增量（搜索 + 详情）→ DeviceServer catalog（places.json）→ 在线**（由调用方处理在线）。
 * 与快照中心距离超过 OFFLINE_SNAPSHOT_MAX_M 时不使用离线搜索，避免错误区域结果。
 */
import { DeviceClient } from '../../../os/device/DeviceClient';
import { runDeviceQuery } from '../../../os/device/deviceStore';
import { getDate as timeGetDate } from '../../../os/TimeService';
import type { Locale } from '../../../os/locale';
import type {
  OfflineAutocompleteLookup,
  OfflineAutocompletePrediction,
  OfflineAutocompleteSource,
  OfflinePlaceRow,
  PlacesSnapshot,
  SearchPlacesQueryResult,
} from '../device';
import type { PlaceSearchResult } from './placeSearch';
import { computeOpeningStatusFromPeriods } from './placeUtils';

export const OFFLINE_SNAPSHOT_MAX_M = 200;
const L2_SEARCH_REUSE_MAX_M = 200;

/** 内部双语文本对，不向外暴露 */
type BiText = { zh: string; en: string };

export type {
  OfflinePlaceRow,
  PlacesSnapshot,
  OfflineAutocompletePrediction,
  OfflineAutocompleteSource,
  OfflineAutocompleteLookup,
};

function pickText(field: string | BiText | undefined | null, locale: Locale): string {
  if (!field) return '';
  if (typeof field === 'string') return field;
  return locale === 'en' ? (field.en || field.zh || '') : (field.zh || field.en || '');
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => deg * (Math.PI / 180);
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// In pure Node unit tests where DeviceClient is not mocked and no HTTP server is
// running (e.g. tests/offlineRouteAutocomplete.test.ts), fall back to running
// the Map device module directly in-process. Stripped out in browser builds.
let vitestDirectRunner: {
  generation: number;
  run: <T>(name: string, args: Record<string, unknown>) => T;
} | null = null;

async function runVitestDirectMapQuery<T>(name: string, args: Record<string, unknown>, gen: number): Promise<T> {
  if (!vitestDirectRunner || vitestDirectRunner.generation !== gen) {
    const enginePath = '../../../device/engine';
    const modulePath = '../device';
    const [{ DeviceServer }, { createMapModule }] = await Promise.all([
      import(/* @vite-ignore */ enginePath),
      import(/* @vite-ignore */ modulePath),
    ]);
    const server = new DeviceServer(process.cwd());
    server.register(createMapModule());
    const session = server.createSession();
    server.importState(session, 'map', {});
    vitestDirectRunner = {
      generation: gen,
      run: <R,>(qName: string, qArgs: Record<string, unknown>) =>
        server.runQuery(session, 'map', qName, qArgs) as R,
    };
  }
  return vitestDirectRunner.run<T>(name, args);
}

/**
 * Query the Map DeviceServer module. In production this always runs
 * `runDeviceQuery('map', name, args)`.
 */
export async function queryMapDevice<T>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const gen = DeviceClient.generation();
  if (import.meta.env?.VITEST && vitestDirectRunner?.generation === gen) {
    return vitestDirectRunner.run<T>(name, args);
  }
  try {
    return await runDeviceQuery<T>('map', name, args);
  } catch (err) {
    // Only engage the in-process Vitest fallback when Node's unmocked fetch
    // rejects a relative `/__device/...` URL (never for real server/mocked 4xx errors).
    if (
      import.meta.env?.VITEST
      && typeof window === 'undefined'
      && err instanceof TypeError
    ) {
      return runVitestDirectMapQuery<T>(name, args, gen);
    }
    throw err;
  }
}

type PlacesMeta = { location: { lat: number; lng: number } | null; generated_at: string | null };

let placesMetaCache: { generation: number; promise: Promise<PlacesMeta | null> } | null = null;
let placesSnapshotCache: { generation: number; promise: Promise<PlacesSnapshot | null> } | null = null;

async function loadPlacesMeta(): Promise<PlacesMeta | null> {
  const gen = DeviceClient.generation();
  if (!placesMetaCache || placesMetaCache.generation !== gen) {
    const promise = queryMapDevice<PlacesMeta>('placesMeta', {}).catch(() => {
      if (placesMetaCache?.promise === promise) placesMetaCache = null;
      return null;
    });
    placesMetaCache = { generation: gen, promise };
  }
  return placesMetaCache.promise;
}

/**
 * 加载 places 快照（按 session generation 缓存）。
 * 失败时清除 inflight Promise 允许下次重试，对外仍以 null 表示快照不可用。
 */
export async function loadPlacesSnapshot(): Promise<PlacesSnapshot | null> {
  const gen = DeviceClient.generation();
  if (!placesSnapshotCache || placesSnapshotCache.generation !== gen) {
    const promise = queryMapDevice<PlacesSnapshot>('placesSnapshot', {}).catch(() => {
      if (placesSnapshotCache?.promise === promise) placesSnapshotCache = null;
      return null;
    });
    placesSnapshotCache = { generation: gen, promise };
  }
  return placesSnapshotCache.promise;
}

type PlacesL2Cache = {
  searches: Record<string, CachedSearchEntry[]>;
  placeDetails?: Record<string, OfflinePlaceRow>;
};

type CachedSearchEntry = {
  searchCenter: { lat: number; lng: number };
  results: PlaceSearchResult[];
};

function pickReusableCachedSearch(
  entries: CachedSearchEntry[] | undefined,
  searchCenter: { lat: number; lng: number },
): CachedSearchEntry | null {
  if (!entries?.length) return null;
  let best: CachedSearchEntry | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const distance = haversineMeters(
      searchCenter.lat,
      searchCenter.lng,
      entry.searchCenter.lat,
      entry.searchCenter.lng,
    );
    if (distance <= L2_SEARCH_REUSE_MAX_M && distance < bestDistance) {
      best = entry;
      bestDistance = distance;
    }
  }
  return best;
}

let placesL2Cache: { generation: number; data: PlacesL2Cache } = {
  generation: -1,
  data: { searches: {} },
};

function readPlacesL2Cache(): PlacesL2Cache {
  const gen = DeviceClient.generation();
  if (placesL2Cache.generation !== gen) {
    placesL2Cache = { generation: gen, data: { searches: {} } };
  }
  return placesL2Cache.data;
}

/** Reset the per-episode in-memory POI search/detail cache (also clears automatically on session reset). */
export function resetOfflinePlaceCache(): void {
  placesL2Cache = { generation: DeviceClient.generation(), data: { searches: {} } };
  placesMetaCache = null;
  placesSnapshotCache = null;
}

/** 在线搜索成功后合并写入单 episode 内存缓存 */
export function cachePlaceResults(
  cacheKey: string,
  searchCenter: { lat: number; lng: number } | null | undefined,
  results: PlaceSearchResult[],
) {
  const k = cacheKey.trim();
  if (!k || !results.length || !searchCenter) return;
  const prev = readPlacesL2Cache();
  const nextEntry: CachedSearchEntry = { searchCenter, results };
  const siblings = prev.searches[k] ?? [];
  prev.searches[k] = [
    nextEntry,
    ...siblings.filter((entry) => {
      if (!entry.searchCenter) return false;
      return (
        haversineMeters(
          searchCenter.lat,
          searchCenter.lng,
          entry.searchCenter.lat,
          entry.searchCenter.lng,
        ) > L2_SEARCH_REUSE_MAX_M
      );
    }),
  ].slice(0, 5);
}

/** 在线拉取详情成功后写入单 episode 内存缓存（供同 episode 离线命中） */
export function cachePlaceDetail(row: OfflinePlaceRow) {
  if (!row.placeId?.trim()) return;
  if (!row.details || typeof row.details !== 'object') return;
  const prev = readPlacesL2Cache();
  prev.placeDetails = { ...prev.placeDetails, [row.placeId]: row };
}

/** 将离线行转为 PlaceSearchResult，BiText 在此解析为当前语言，距离始终基于 distanceOrigin。 */
function rowToPlaceSearchResult(
  row: OfflinePlaceRow,
  distanceOrigin: { lat: number; lng: number } | null | undefined,
  locale: Locale,
): PlaceSearchResult {
  const distanceMeters = distanceOrigin
    ? Math.round(haversineMeters(distanceOrigin.lat, distanceOrigin.lng, row.lat, row.lng))
    : undefined;
  const rawHrs = row.details?.regularOpeningHours as { periods?: unknown[] } | undefined;
  const hasPeriods = Array.isArray(rawHrs?.periods) && rawHrs!.periods!.length > 0;
  const hoursStatus = hasPeriods ? computeOpeningStatusFromPeriods(rawHrs as { periods: any[] }, timeGetDate(), locale) : null;

  const d = row.details;
  let primaryTypeDisplayName: string | undefined;
  if (d?.primaryTypeDisplayName) {
    primaryTypeDisplayName = pickText(d.primaryTypeDisplayName as string | BiText, locale);
  }

  return {
    placeId: row.placeId,
    name: pickText(row.name, locale),
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    userRatingCount: row.userRatingCount,
    types: row.types || [],
    primaryType: row.primaryType,
    primaryTypeDisplayName,
    businessStatus: (d?.businessStatus as string | undefined) ?? undefined,
    formattedAddress: pickText(row.formattedAddress, locale) || '',
    internationalPhoneNumber: row.internationalPhoneNumber ?? (d?.internationalPhoneNumber as string | undefined),
    openNow: hoursStatus?.isOpen,
    closesAt: hoursStatus?.closesAt ?? undefined,
    opensNextLabel: hoursStatus?.opensNextLabel ?? undefined,
    distanceMeters,
  };
}

export interface OfflineSearchResult {
  results: PlaceSearchResult[];
  nextPageToken?: string;
}

const OFFLINE_TOKEN_PREFIX = 'offline:';

export function parseOfflinePageToken(token: string): number | null {
  if (!token.startsWith(OFFLINE_TOKEN_PREFIX)) return null;
  const offset = parseInt(token.slice(OFFLINE_TOKEN_PREFIX.length), 10);
  return Number.isFinite(offset) ? offset : null;
}

/**
 * 离线搜索：默认 searchCenter 必须在快照中心 200m 内；无 searchCenter 时不使用离线。
 * 结果里的 distanceMeters 由 distanceOrigin 决定，避免把“搜哪儿”和“离我多远”混为一谈。
 * 支持分页：pageSize 控制每页条数，offset 控制起始位置。
 */
export async function searchPlacesOffline(
  textQuery: string,
  searchCenter: { lat: number; lng: number } | null | undefined,
  distanceOrigin: { lat: number; lng: number } | null | undefined,
  locale: Locale,
  pageSize = 20,
  offset = 0,
  options: { allowAcrossSnapshot?: boolean } = {},
): Promise<OfflineSearchResult> {
  if (!searchCenter) return { results: [] };

  const indexKey = textQuery.trim();
  if (!indexKey) return { results: [] };

  const cache = readPlacesL2Cache();
  const cached = pickReusableCachedSearch(cache.searches[indexKey], searchCenter);
  if (cached?.results.length) {
    const meta = await loadPlacesMeta();
    if (!meta?.location) return { results: [] };
    const distToSnap = haversineMeters(
      searchCenter.lat,
      searchCenter.lng,
      meta.location.lat,
      meta.location.lng,
    );
    if (distToSnap > OFFLINE_SNAPSHOT_MAX_M && !options.allowAcrossSnapshot) {
      return { results: [] };
    }

    let cachedResults = cached.results;
    if (indexKey === '加油站') {
      const catalogPlaces = await queryMapDevice<Record<string, OfflinePlaceRow>>(
        'placesByIds',
        { ids: cached.results.map((r) => r.placeId) },
      ).catch(() => ({} as Record<string, OfflinePlaceRow>));
      cachedResults = cached.results.filter((result) => {
        const place = catalogPlaces[result.placeId] ?? result;
        return place.primaryType === 'gas_station' || place.types?.includes('gas_station');
      });
    }

    if (cachedResults.length) {
      const effectiveDistanceOrigin = distanceOrigin ?? searchCenter;
      const page = cachedResults.slice(offset, offset + pageSize).map((c) => ({
        ...c,
        distanceMeters: effectiveDistanceOrigin
          ? Math.round(haversineMeters(effectiveDistanceOrigin.lat, effectiveDistanceOrigin.lng, c.lat, c.lng))
          : undefined,
      }));
      const nextOffset = offset + pageSize;
      return {
        results: page,
        nextPageToken: nextOffset < cachedResults.length ? `${OFFLINE_TOKEN_PREFIX}${nextOffset}` : undefined,
      };
    }
  }

  const res = await queryMapDevice<SearchPlacesQueryResult>('searchPlaces', {
    query: indexKey,
    offset,
    limit: pageSize,
    searchCenter,
    allowAcrossSnapshot: Boolean(options.allowAcrossSnapshot),
  }).catch(() => null);

  if (!res || res.outOfRange || !res.rows.length) {
    return { results: [] };
  }

  const out = res.rows.map((row) => rowToPlaceSearchResult(row, distanceOrigin ?? searchCenter, locale));
  const nextOffset = offset + pageSize;
  return {
    results: out,
    nextPageToken: nextOffset < res.total ? `${OFFLINE_TOKEN_PREFIX}${nextOffset}` : undefined,
  };
}

/** 地点详情：单 episode 内存增量 → DeviceServer catalog（不受距离限制） */
export async function getPlaceDetailOffline(placeId: string): Promise<OfflinePlaceRow | null> {
  const l2 = readPlacesL2Cache();
  const fromLs = l2.placeDetails?.[placeId];
  if (fromLs) return fromLs;

  return queryMapDevice<OfflinePlaceRow | null>('placeById', { placeId }).catch(() => null);
}

/** 从 OfflinePlaceRow 获取已解析语言的名称 */
export function getOfflinePlaceRowName(row: OfflinePlaceRow, locale: Locale): string {
  return pickText(row.name, locale);
}

export async function getAutocompleteOffline(options: {
  input: string;
  locale: Locale;
  placesOnly?: boolean;
  limit?: number;
  allowSearchIndexFallback?: boolean;
  requireOfflineCoordinates?: boolean;
}): Promise<OfflineAutocompleteLookup> {
  const q = options.input.trim();
  if (!q) return { predictions: [], source: 'miss' };

  const localPlaceIds: string[] = [];
  if (options.requireOfflineCoordinates) {
    const localDetails = readPlacesL2Cache().placeDetails;
    if (localDetails) {
      for (const [id, row] of Object.entries(localDetails)) {
        if (Number.isFinite(row?.lat) && Number.isFinite(row?.lng)) {
          localPlaceIds.push(id);
        }
      }
    }
  }

  return queryMapDevice<OfflineAutocompleteLookup>('autocomplete', {
    input: q,
    locale: options.locale,
    placesOnly: options.placesOnly === true,
    limit: options.limit ?? 10,
    allowSearchIndexFallback: Boolean(options.allowSearchIndexFallback),
    requireOfflineCoordinates: Boolean(options.requireOfflineCoordinates),
    localPlaceIds,
  }).catch(() => ({ predictions: [], source: 'miss' as const }));
}
