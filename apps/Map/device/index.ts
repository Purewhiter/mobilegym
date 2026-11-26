/**
 * Map on the device server.
 *
 * The offline geographic catalog (`places.json` ~3 MB and `routes.json` ~9 MB)
 * is loaded once per server process and shared across every session, instead of
 * being bundled by Vite and fetched/parsed by every browser page.
 *
 * Session state keeps the persistent fields of `MapState` (`user`,
 * `searchHistory`, `settings`) via `syncSetState` (`__replace`), while page-only
 * keys (`_temp`, `currentLocation`, `currentView`) stay on the page.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog } from '../../../device/engine';
import type { Locale } from '../../../os/locale';
import type { MapSearchHistoryEntry, SettingsState } from '../state';
import type { MAP_CONFIG } from '../data';

export interface MapDeviceState {
  user?: typeof MAP_CONFIG.user;
  searchHistory?: MapSearchHistoryEntry[];
  settings?: SettingsState;
}

export const MAP_STATE_KEYS = ['user', 'searchHistory', 'settings'] as const satisfies readonly (keyof MapDeviceState)[];
const IGNORED_MAP_PAGE_KEYS = ['_temp', 'currentLocation', 'currentView'] as const;
const ALLOWED_MAP_KEYS = new Set<string>([...MAP_STATE_KEYS, ...IGNORED_MAP_PAGE_KEYS]);

export const OFFLINE_SNAPSHOT_MAX_M = 200;
const NEAR_POI_MATCH_M = 50;

type BiText = { zh: string; en: string };

export type OfflinePlaceRow = {
  placeId: string;
  name: string | BiText;
  lat: number;
  lng: number;
  rating?: number;
  userRatingCount?: number;
  types: string[];
  primaryType?: string;
  formattedAddress: string | BiText;
  internationalPhoneNumber?: string;
  distanceMeters?: number;
  details?: Record<string, unknown> | null;
};

export type OfflineAutocompletePrediction = {
  kind: 'place' | 'query';
  place_id: string;
  description: string;
  main_text: string;
  secondary_text: string;
  distance_meters?: number;
};

export type OfflineAutocompleteSource =
  | 'autocomplete_index'
  | 'search_index_fallback'
  | 'miss';

export type OfflineAutocompleteLookup = {
  predictions: OfflineAutocompletePrediction[];
  source: OfflineAutocompleteSource;
};

export type PlacesSnapshot = {
  location: { lat: number; lng: number };
  generated_at?: string;
  places: Record<string, OfflinePlaceRow>;
  search_index: Record<string, string[]>;
  autocomplete_index?: Record<string, OfflineAutocompletePrediction[]>;
};

export type OfflineRoutePayloadRaw = {
  mode: string;
  duration: string | BiText;
  distance: string | BiText;
  distance_meters: number;
  duration_seconds: number;
  encodedPolyline: string | null;
  endLocation: { lat: number; lng: number } | null;
  routeLabels?: string[];
  steps: Array<{
    instruction: string | BiText;
    distance: string | BiText;
    distanceMeters: number;
    maneuver?: string;
  }>;
};

export type RoutesSnapshot = {
  location: { lat: number; lng: number };
  generated_at?: string;
  routes: Record<string, OfflineRoutePayloadRaw>;
};

export interface SearchPlacesQueryResult {
  location: { lat: number; lng: number } | null;
  outOfRange: boolean;
  rows: OfflinePlaceRow[];
  total: number;
}

export interface ResolveRouteQueryResult {
  destId: string;
  originId: string | null;
  originNearSnap: boolean;
  currentKey: string | null;
  pairKey: string | null;
  currentRoute: OfflineRoutePayloadRaw | null;
  pairRoute: OfflineRoutePayloadRaw | null;
}

interface MapCatalogExtras {
  placesSnapshot: PlacesSnapshot;
  routesSnapshot: RoutesSnapshot;
  placeEntries: Array<[string, OfflinePlaceRow]>;
}

type Ctx = AppContext<MapDeviceState>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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

function pickText(field: string | BiText | undefined | null, locale: Locale): string {
  if (!field) return '';
  if (typeof field === 'string') return field;
  return locale === 'en' ? (field.en || field.zh || '') : (field.zh || field.en || '');
}

function normalizeAutocompletePrediction(value: unknown): OfflineAutocompletePrediction | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== 'place' && kind !== 'query') return null;
  const mainText = String(record.main_text ?? record.mainText ?? '').trim();
  const description = String(record.description ?? mainText).trim();
  if (!mainText && !description) return null;
  const placeId = String(record.place_id ?? record.placeId ?? '').trim();
  if (kind === 'place' && !placeId) return null;
  const distance = record.distance_meters ?? record.distanceMeters;
  return {
    kind,
    place_id: placeId,
    description: description || mainText,
    main_text: mainText || description,
    secondary_text: String(record.secondary_text ?? record.secondaryText ?? ''),
    distance_meters: typeof distance === 'number' && Number.isFinite(distance) ? distance : undefined,
  };
}

function buildFallbackAutocomplete(
  snap: PlacesSnapshot,
  input: string,
  locale: Locale,
  placesOnly: boolean,
  limit: number,
): OfflineAutocompletePrediction[] {
  const q = input.trim();
  if (!q) return [];

  const out: OfflineAutocompletePrediction[] = [];
  const seen = new Set<string>();
  const keys = Object.keys(snap.search_index || {})
    .filter((key) => key.startsWith(q) || key.includes(q))
    .slice(0, limit);

  for (const key of keys) {
    if (!placesOnly && !seen.has(`q:${key}`)) {
      out.push({
        kind: 'query',
        place_id: '',
        description: key,
        main_text: key,
        secondary_text: '',
      });
      seen.add(`q:${key}`);
    }

    for (const id of snap.search_index[key] || []) {
      const row = snap.places[id];
      if (!row || !Number.isFinite(row.lat) || !Number.isFinite(row.lng)) continue;
      const name = pickText(row.name, locale);
      if (!name || seen.has(`p:${id}`)) continue;
      out.push({
        kind: 'place',
        place_id: id,
        description: name,
        main_text: name,
        secondary_text: pickText(row.formattedAddress, locale),
        distance_meters: row.distanceMeters,
      });
      seen.add(`p:${id}`);
      break;
    }

    if (out.length >= limit) break;
  }

  return out.slice(0, limit);
}

function findNearestPlaceId(
  lat: number,
  lng: number,
  entries: Array<[string, OfflinePlaceRow]>,
): string | null {
  let best: string | null = null;
  let bestD = Infinity;
  for (const [id, p] of entries) {
    const d = haversineMeters(lat, lng, p.lat, p.lng);
    if (d < NEAR_POI_MATCH_M && d < bestD) {
      bestD = d;
      best = id;
    }
  }
  return best;
}

function parseCoords(raw: unknown): { lat: number; lng: number } | null {
  if (!isPlainObject(raw)) return null;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

function loadCatalog(root: string): Catalog {
  const dataDir = join(root, 'apps', 'Map', 'data');
  const placesSnapshot = JSON.parse(readFileSync(join(dataDir, 'places.json'), 'utf8')) as PlacesSnapshot;
  const routesSnapshot = JSON.parse(readFileSync(join(dataDir, 'routes.json'), 'utf8')) as RoutesSnapshot;
  const extras: MapCatalogExtras = {
    placesSnapshot,
    routesSnapshot,
    placeEntries: Object.entries(placesSnapshot.places || {}),
  };
  return {
    collections: new Map(),
    extras: extras as unknown as Record<string, unknown>,
  };
}

const extras = (ctx: Ctx) => ctx.catalog.extras as unknown as MapCatalogExtras;

function validateAndImportState(raw: unknown): MapDeviceState {
  if (!isPlainObject(raw)) {
    throw new DeviceError(400, 'map state must be an object');
  }
  const unknown = Object.keys(raw).filter((k) => !ALLOWED_MAP_KEYS.has(k));
  if (unknown.length > 0) {
    throw new DeviceError(400, `map state has unsupported key(s): ${unknown.join(', ')}`);
  }
  if (raw.user !== undefined && !isPlainObject(raw.user)) {
    throw new DeviceError(400, 'map state.user must be an object');
  }
  if (raw.searchHistory !== undefined && !Array.isArray(raw.searchHistory)) {
    throw new DeviceError(400, 'map state.searchHistory must be an array');
  }
  if (raw.settings !== undefined && !isPlainObject(raw.settings)) {
    throw new DeviceError(400, 'map state.settings must be an object');
  }
  const state: Record<string, unknown> = {};
  for (const key of MAP_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
      state[key] = raw[key];
    }
  }
  return state as MapDeviceState;
}

const commands: AppModule<MapDeviceState>['commands'] = {
  __replace(ctx, [state]) {
    ctx.state = validateAndImportState(state);
  },
};

const queries: AppModule<MapDeviceState>['queries'] = {
  placesSnapshot(ctx) {
    return extras(ctx).placesSnapshot;
  },

  routesSnapshot(ctx) {
    return extras(ctx).routesSnapshot;
  },

  placesMeta(ctx) {
    const snap = extras(ctx).placesSnapshot;
    return { location: snap.location ?? null, generated_at: snap.generated_at ?? null };
  },

  placeById(ctx, args) {
    const id = String(args.placeId ?? args.id ?? '').trim();
    if (!id) return null;
    return extras(ctx).placesSnapshot.places?.[id] ?? null;
  },

  placesByIds(ctx, args) {
    const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
    const places = extras(ctx).placesSnapshot.places || {};
    const out: Record<string, OfflinePlaceRow> = {};
    for (const id of ids) {
      const row = places[id];
      if (row) out[id] = row;
    }
    return out;
  },

  searchPlaces(ctx, args): SearchPlacesQueryResult {
    const snap = extras(ctx).placesSnapshot;
    if (!snap?.location) {
      return { location: null, outOfRange: false, rows: [], total: 0 };
    }
    const searchCenter = parseCoords(args.searchCenter);
    const allowAcrossSnapshot = Boolean(args.allowAcrossSnapshot);
    if (searchCenter && !allowAcrossSnapshot) {
      const distToSnap = haversineMeters(
        searchCenter.lat,
        searchCenter.lng,
        snap.location.lat,
        snap.location.lng,
      );
      if (distToSnap > OFFLINE_SNAPSHOT_MAX_M) {
        return { location: snap.location, outOfRange: true, rows: [], total: 0 };
      }
    }

    const indexKey = String(args.query ?? '').trim();
    if (!indexKey) {
      return { location: snap.location, outOfRange: false, rows: [], total: 0 };
    }

    const ids = snap.search_index?.[indexKey];
    if (!Array.isArray(ids) || ids.length === 0) {
      return { location: snap.location, outOfRange: false, rows: [], total: 0 };
    }

    const offset = typeof args.offset === 'number' && Number.isFinite(args.offset)
      ? Math.max(0, Math.floor(args.offset))
      : 0;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(0, Math.floor(args.limit))
      : 20;

    const pageIds = limit === 0 ? ids.slice(offset) : ids.slice(offset, offset + limit);
    const rows: OfflinePlaceRow[] = [];
    for (const id of pageIds) {
      const row = snap.places?.[String(id)];
      if (row) rows.push(row);
    }

    return {
      location: snap.location,
      outOfRange: false,
      rows,
      total: ids.length,
    };
  },

  autocomplete(ctx, args): OfflineAutocompleteLookup {
    const q = String(args.input ?? '').trim();
    if (!q) return { predictions: [], source: 'miss' };

    const snap = extras(ctx).placesSnapshot;
    if (!snap) return { predictions: [], source: 'miss' };

    const locale: Locale = args.locale === 'en' ? 'en' : 'zh-Hans';
    const placesOnly = args.placesOnly === true;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(0, Math.floor(args.limit))
      : 10;
    const requireOfflineCoordinates = Boolean(args.requireOfflineCoordinates);
    const allowSearchIndexFallback = Boolean(args.allowSearchIndexFallback);
    const localPlaceIds = new Set<string>(
      Array.isArray(args.localPlaceIds) ? args.localPlaceIds.map(String) : [],
    );

    const autocompleteIndex = snap.autocomplete_index || {};
    if (Object.prototype.hasOwnProperty.call(autocompleteIndex, q)) {
      const cached = (autocompleteIndex[q] || [])
        .map(normalizeAutocompletePrediction)
        .filter((p): p is OfflineAutocompletePrediction => p !== null)
        .filter((p) => !placesOnly || p.kind === 'place')
        .filter((p) => {
          if (!requireOfflineCoordinates || p.kind !== 'place') return true;
          if (localPlaceIds.has(p.place_id)) return true;
          const row = snap.places[p.place_id];
          return Number.isFinite(row?.lat) && Number.isFinite(row?.lng);
        })
        .slice(0, limit);
      if (cached.length || !requireOfflineCoordinates) {
        return { predictions: cached, source: 'autocomplete_index' };
      }
    }

    if (allowSearchIndexFallback) {
      const fallback = buildFallbackAutocomplete(snap, q, locale, placesOnly, limit);
      return {
        predictions: fallback,
        source: fallback.length > 0 ? 'search_index_fallback' : 'miss',
      };
    }

    return { predictions: [], source: 'miss' };
  },

  routeBetween(ctx, args) {
    const routes = extras(ctx).routesSnapshot.routes || {};
    let key: string;
    if (typeof args.key === 'string' && args.key) {
      key = args.key;
    } else {
      const originId = String(args.originId ?? '').trim();
      const destId = String(args.destId ?? '').trim();
      const mode = String(args.mode ?? '').trim().toUpperCase();
      if (!originId || !destId || !mode) return null;
      key = `${originId}>${destId}>${mode}`;
    }
    return routes[key] ?? null;
  },

  resolveRoute(ctx, args): ResolveRouteQueryResult | null {
    const origin = parseCoords(args.origin);
    const destination = parseCoords(args.destination);
    const mode = String(args.mode ?? '').toUpperCase();
    if (!origin || !destination || (mode !== 'WALKING' && mode !== 'DRIVING')) {
      return null;
    }

    const ex = extras(ctx);
    const destId = findNearestPlaceId(destination.lat, destination.lng, ex.placeEntries);
    if (!destId) return null;

    const routesSnap = ex.routesSnapshot;
    const routes = routesSnap?.routes || {};
    const originNearSnap = Boolean(routesSnap?.location) &&
      haversineMeters(origin.lat, origin.lng, routesSnap.location.lat, routesSnap.location.lng) <= OFFLINE_SNAPSHOT_MAX_M;
    const originId = findNearestPlaceId(origin.lat, origin.lng, ex.placeEntries);

    const currentKey = originNearSnap ? `current>${destId}>${mode}` : null;
    const pairKey = originId ? `${originId}>${destId}>${mode}` : null;
    return {
      destId,
      originId,
      originNearSnap,
      currentKey,
      pairKey,
      currentRoute: currentKey ? (routes[currentKey] ?? null) : null,
      pairRoute: pairKey ? (routes[pairKey] ?? null) : null,
    };
  },
};

export function createMapModule(): AppModule<MapDeviceState> {
  return {
    appId: 'map',
    loadCatalog,
    materialize() {},
    exportState: (ctx) => ctx.state,
    importState: validateAndImportState,
    commands,
    queries,
  };
}
