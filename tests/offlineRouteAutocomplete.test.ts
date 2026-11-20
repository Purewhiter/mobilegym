import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cachePlaceDetail, getAutocompleteOffline, getPlaceDetailOffline } from '../apps/Map/utils/offlinePlaceStore';

const libraryId = 'ChIJXf50xoBR8DUREYBJ49m1MRo';
const uncachedLibraryId = 'ChIJOVhLb4BR8DUR-HefplgvU7I';
const offlineRouteOptions = {
  locale: 'zh-Hans',
  placesOnly: true,
  requireOfflineCoordinates: true,
  allowSearchIndexFallback: true,
} as const;

describe('offline route point autocomplete', () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('applies the suggestion limit after dropping places without offline coordinates', async () => {
    const result = await getAutocompleteOffline({ ...offlineRouteOptions, input: '国家图书馆', limit: 1 });
    expect(result.predictions.map(p => p.place_id)).toEqual([libraryId]);

    const onlineOptions = { input: '国家图书馆', locale: 'zh-Hans', placesOnly: true, limit: 1 } as const;
    expect((await getAutocompleteOffline(onlineOptions)).predictions[0].place_id).toBe(uncachedLibraryId);
  });

  it('keeps suggestions whose coordinates are available in the local detail cache', async () => {
    cachePlaceDetail({
      placeId: uncachedLibraryId,
      name: '中国国家图书馆',
      formattedAddress: '北京市海淀区万泉庄',
      lat: 39.967,
      lng: 116.317,
      types: [],
      details: {},
    });

    const result = await getAutocompleteOffline({ ...offlineRouteOptions, input: '国家图书馆', limit: 1 });
    expect(result.predictions[0].place_id).toBe(uncachedLibraryId);
  });

  it('tries the local search index when every cached suggestion is unavailable', async () => {
    const result = await getAutocompleteOffline({ ...offlineRouteOptions, input: '万柳的北京华联' });
    expect(result.source).toBe('search_index_fallback');
    expect(result.predictions).toHaveLength(1);
    const detail = await getPlaceDetailOffline(result.predictions[0].place_id);
    expect(Number.isFinite(detail?.lat) && Number.isFinite(detail?.lng)).toBe(true);
  });
});
