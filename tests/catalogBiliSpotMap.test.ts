import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBilibiliModule } from '../apps/Bilibili/device';
import { createSpotifyModule } from '../apps/Spotify/device';
import { createMapModule } from '../apps/Map/device';
import { createDeviceServer } from '../device/server';
import { DeviceError, DeviceServer, type Session } from '../device/engine';
import { createStateOnlyModule } from '../device/stateOnly';

const repoRoot = process.cwd();

// Lightweight Bilibili fixture so unit tests stay fast (<100ms).
const biliFixtureRoot = mkdtempSync(join(tmpdir(), 'mg-bili-fixture-'));
mkdirSync(join(biliFixtureRoot, 'apps', 'Bilibili', 'data'), { recursive: true });
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'videos.json'),
  JSON.stringify([
    {
      id: 'BVtest001',
      title: 'Test Video One',
      cover: './images/covers/v1.jpg',
      author: 'Test Creator',
      plays: 12000,
      danmaku: 40,
      duration: '03:20',
      date: 1767540424,
      partition: '科技数码',
    },
    {
      id: 'BVtest002',
      title: 'Test Video Two',
      cover: './images/covers/v2.jpg',
      author: 'Test Creator',
      plays: 35000,
      danmaku: 90,
      duration: '05:10',
      date: 1767540500,
      partition: '科技数码',
    },
  ]),
);
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'authors.json'),
  JSON.stringify({
    '80001': {
      mid: 80001,
      name: 'Test Creator',
      face: './images/avatars/u1.jpg',
      sign: 'hello',
      level: 6,
      follower: 54321,
      following: 10,
      likes: 99999,
      videos: [{ id: 'BVtest001' }, { id: 'BVtest002' }],
    },
  }),
);
writeFileSync(join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'commenters.json'), JSON.stringify({}));
writeFileSync(join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'recommend.json'), JSON.stringify([{ id: 'BVtest001' }]));
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'videoTags.json'),
  JSON.stringify({ BVtest001: ['AI', '编程', '开源'] }),
);
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'videoOnline.json'),
  JSON.stringify({ BVtest001: '1.5万+' }),
);
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'videoComments.json'),
  JSON.stringify({
    BVtest001: {
      count: 1,
      comments: [
        {
          rpid: 'c1',
          mid: '80002',
          uname: '评论员甲',
          avatar: './images/avatars/c1.jpg',
          message: '这是一条测试评论',
          like: 5,
          ctime: 1767540600,
          location: 'IP属地：北京',
        },
      ],
    },
  }),
);
writeFileSync(
  join(biliFixtureRoot, 'apps', 'Bilibili', 'data', 'rankings.json'),
  JSON.stringify({
    全站: [
      { id: 'BVtest001', title: '  Test Video One  ', rank: 1, partition: '科技数码' },
      { id: 'BVtest002', title: 'Test Video Two', rank: 2, partition: '科技数码' },
    ],
  }),
);

let generation = 0;
let queryCalls: Array<{ appId: string; name: string; args: Record<string, unknown> }> = [];
let realServer: DeviceServer;
let realSession: Session;
let biliServer: DeviceServer;
let biliSession: Session;
let queue: Promise<unknown> = Promise.resolve();

function pickServer(appId: string): { server: DeviceServer; session: Session } {
  if (appId === 'bilibili') return { server: biliServer, session: biliSession };
  return { server: realServer, session: realSession };
}

class MockStaleError extends Error {}

vi.mock('../os/device/DeviceClient', () => {
  const api = {
    getState: async (appId: string) => {
      const { server, session } = pickServer(appId);
      if (!server.isInitialized(session, appId)) {
        return { initialized: false, version: session.version, state: null };
      }
      return {
        initialized: true,
        version: session.version,
        state: structuredClone(server.exportState(session, appId)),
      };
    },
    putState: async (appId: string, state: unknown) => {
      const { server, session } = pickServer(appId);
      const next = server.importState(session, appId, structuredClone(state));
      return { version: session.version, state: structuredClone(next) };
    },
    command: async (appId: string, name: string, args: unknown[], now: number) => {
      const { server, session } = pickServer(appId);
      return structuredClone(server.runCommand(session, appId, name, structuredClone(args), { now }));
    },
    query: async (appId: string, name: string, args: Record<string, unknown>) => {
      queryCalls.push({ appId, name, args: structuredClone(args) });
      const { server, session } = pickServer(appId);
      return structuredClone(server.runQuery(session, appId, name, structuredClone(args)));
    },
  };
  return {
    DeviceClient: {
      generation: () => generation,
      sessionId: async () => `${realSession.id}:${generation}`,
      hold: () => {},
      whenIdle: () => queue.then(() => {}),
      exclusive: <T,>(fn: (a: typeof api) => Promise<T>, origin = generation) => {
        const result = queue.then(async () => {
          if (origin !== generation) throw new MockStaleError();
          return fn(api);
        });
        queue = result.catch(() => {});
        return result;
      },
      query: api.query,
    },
    DeviceStaleError: MockStaleError,
  };
});

const spotifyLoader = await import('../apps/Spotify/data/loader');
const {
  cachePlaceDetail,
  cachePlaceResults,
  getAutocompleteOffline,
  getPlaceDetailOffline,
  parseOfflinePageToken,
  resetOfflinePlaceCache,
  searchPlacesOffline,
} = await import('../apps/Map/utils/offlinePlaceStore');
const {
  cacheRouteByKey,
  getOfflineRoutePayload,
  resetOfflineRouteCache,
} = await import('../apps/Map/utils/offlineRouteStore');

afterAll(() => {
  rmSync(biliFixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  generation += 1;
  queryCalls = [];

  realServer = new DeviceServer(repoRoot, undefined, createStateOnlyModule);
  realServer.register(createSpotifyModule({ cdnBase: 'https://cdn.test' }));
  realServer.register(createMapModule());
  realSession = realServer.createSession();
  realServer.importState(realSession, 'spotify', {});
  realServer.importState(realSession, 'map', {});

  biliServer = new DeviceServer(biliFixtureRoot, undefined, createStateOnlyModule);
  biliServer.register(createBilibiliModule({ cdnBase: 'https://cdn.test' }));
  biliSession = biliServer.createSession();
  biliServer.importState(biliSession, 'bilibili', {});

  spotifyLoader.clearCache();
  resetOfflinePlaceCache();
  resetOfflineRouteCache();
});

describe('Bilibili DeviceServer catalog queries, importState validation & cleanup', () => {
  it('deletes redundant videoDetails.jsonl and exposes all needed catalog queries', () => {
    expect(existsSync(join(repoRoot, 'apps', 'Bilibili', 'data', 'videoDetails.jsonl'))).toBe(false);

    const byName = biliServer.runQuery(biliSession, 'bilibili', 'authorByName', { name: '  test creator ' }) as any;
    expect(byName?.mid).toBe('80001');
    expect(byName?.author?.face).toBe('https://cdn.test/bilibili/images/avatars/u1.jpg');

    const byAuthor = biliServer.runQuery(biliSession, 'bilibili', 'videosByAuthor', { author: 'Test Creator' }) as any[];
    expect(byAuthor.map((v) => v.id)).toEqual(['BVtest001', 'BVtest002']);

    expect(biliServer.runQuery(biliSession, 'bilibili', 'bvidByTitle', { title: 'Test Video One' })).toBe('BVtest001');
    expect(biliServer.runQuery(biliSession, 'bilibili', 'bvidByTitle', { title: 'Missing' })).toBeNull();

    const strictHit = biliServer.runQuery(biliSession, 'bilibili', 'videoDetail', { bvid: 'BVtest001', strict: true }) as any;
    expect(strictHit.tags).toEqual(['AI', '编程', '开源']);
    expect(strictHit.online).toBe('1.5万+');
    expect(strictHit.comments.comments[0].uname).toBe('评论员甲');

    expect(biliServer.runQuery(biliSession, 'bilibili', 'videoDetail', { bvid: 'BVmissing', strict: true })).toBeNull();
    // Non-strict keeps frontend fallback to first catalog video.
    const nonStrict = biliServer.runQuery(biliSession, 'bilibili', 'videoDetail', { bvid: 'BVmissing' }) as any;
    expect(nonStrict.video.id).toBe('BVtest001');
  });

  it('validates Bilibili importState with DeviceError(400)', () => {
    for (const bad of [null, 'str', [], { unknownKey: 1 }, { user: [] }, { settings: 'bad' }]) {
      let caught: unknown;
      try {
        biliServer.importState(biliSession, 'bilibili', bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DeviceError);
      expect((caught as DeviceError).status).toBe(400);
    }
    expect(() => biliServer.importState(biliSession, 'bilibili', { user: {}, settings: {} })).not.toThrow();
  });
});

describe('Spotify DeviceServer catalog, CDN resolution, loader & importState validation', () => {
  it('loads all 5 catalogs server-side with custom cdnBase and answers queries', () => {
    const categories = realServer.runQuery(realSession, 'spotify', 'categories', {}) as Record<string, any>;
    expect(Object.keys(categories).length).toBeGreaterThan(10);
    const serializedCategories = JSON.stringify(categories);
    expect(serializedCategories).toContain('https://cdn.test/spotify/');

    const jaySongs = realServer.runQuery(realSession, 'spotify', 'searchLocal', { query: '周杰伦', limit: 3 }) as any[];
    expect(jaySongs).toHaveLength(3);
    expect(jaySongs[0].cover).toMatch(/^https:\/\/cdn\.test\/spotify\/|^https?:\/\//);

    const counts = realServer.runQuery(realSession, 'spotify', 'searchSongCounts', { keys: ['周杰伦', 'nonexistent'] }) as Record<string, number>;
    expect(counts['周杰伦']).toBeGreaterThanOrEqual(3);
    expect(counts.nonexistent).toBe(0);

    const artistTracks = realServer.runQuery(realSession, 'spotify', 'artistTracks', { artist: 'Taylor Swift' }) as any[];
    expect(Array.isArray(artistTracks)).toBe(true);
    expect(artistTracks.length).toBeGreaterThan(0);

    const albumInfo = realServer.runQuery(realSession, 'spotify', 'albumInfo', { albumName: '1989' }) as any;
    expect(albumInfo).toBeTruthy();
    expect(typeof albumInfo.title).toBe('string');

    const allTracks = realServer.runQuery(realSession, 'spotify', 'allCatalogTracks', {}) as any[];
    expect(allTracks.length).toBeGreaterThan(20);
    const resolved = realServer.runQuery(realSession, 'spotify', 'resolvePlaylistTracks', {
      trackIds: [jaySongs[0].id, 'extra_1'],
      extraTracks: [{ id: 'extra_1', title: 'Extra', artist: 'A', cover: '', duration: '3:00' }],
    }) as any[];
    expect(resolved.map((t) => t.id)).toEqual([jaySongs[0].id, 'extra_1']);
  });

  it('loader queries DeviceServer, caches within a generation, and resets on generation bump', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('loader must not call fetch');
    });
    try {
      const cats1 = await spotifyLoader.loadCategories();
      const cats2 = await spotifyLoader.loadCategories();
      expect(cats1).toBe(cats2);
      expect(spotifyLoader.getCategoriesSync()).toBe(cats1);
      expect(queryCalls.filter((c) => c.appId === 'spotify' && c.name === 'categories')).toHaveLength(1);

      const tracks = await spotifyLoader.loadArtistTracksByName('周杰伦');
      expect(tracks && tracks.length).toBeGreaterThan(0);

      // Generation reset clears all loader caches automatically.
      generation += 1;
      expect(spotifyLoader.getCategoriesSync()).toBeNull();
      const cats3 = await spotifyLoader.loadCategories();
      expect(cats3).not.toBe(cats1);
      expect(queryCalls.filter((c) => c.appId === 'spotify' && c.name === 'categories')).toHaveLength(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('validates Spotify importState with DeviceError(400)', () => {
    for (const bad of [
      null,
      [],
      { bogus: true },
      { queue: 'not-array' },
      { isPlaying: 'true' },
      { repeat: 'forever' },
      { settings: [] },
      { currentTrack: 'nope' },
    ]) {
      let caught: unknown;
      try {
        realServer.importState(realSession, 'spotify', bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DeviceError);
      expect((caught as DeviceError).status).toBe(400);
    }
    expect(() => realServer.importState(realSession, 'spotify', { isPlaying: false, repeat: 'off', queue: [] })).not.toThrow();
  });
});

describe('Map DeviceServer catalog, offline stores, ActivityRouteHost & cleanup', () => {
  it('registers Map and Spotify in createDeviceServer and validates Map importState/exportState', () => {
    const { server } = createDeviceServer({ root: repoRoot, cdnBase: 'https://cdn.example' });
    expect(server.appIds()).toContain('map');
    expect(server.appIds()).toContain('spotify');
    expect(server.appIds()).toContain('bilibili');

    const session = server.createSession();
    const validState = {
      user: { id: 'u1', name: 'pure' },
      searchHistory: [{ id: 'h1', kind: 'query', text: '咖啡馆' }],
      settings: { locationPrivacy: { saveRecentSearches: true } },
    };
    const exported = server.importState(session, 'map', {
      ...validState,
      currentView: { type: 'explore' },
      _temp: { ignored: true },
    });
    expect(exported).toEqual(validState);

    server.runCommand(session, 'map', '__replace', [{ ...validState, searchHistory: [] }], { now: 1000 });
    expect((server.exportState(session, 'map') as any).searchHistory).toEqual([]);

    for (const bad of [
      null,
      [],
      { unknown: 1 },
      { user: [] },
      { searchHistory: {} },
      { settings: null },
    ]) {
      let caught: unknown;
      try {
        server.importState(session, 'map', bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DeviceError);
      expect((caught as DeviceError).status).toBe(400);
    }
  });

  it('serves Map places, pagination, autocomplete, and routes through DeviceServer without fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('offline Map stores must not call fetch');
    });
    try {
      const meta = realServer.runQuery(realSession, 'map', 'placesMeta', {}) as any;
      expect(meta?.location?.lat).toBeTypeOf('number');
      const snapCenter = meta.location as { lat: number; lng: number };

      // Search pagination + distance gate
      const page1 = await searchPlacesOffline('咖啡馆', snapCenter, snapCenter, 'zh-Hans', 5, 0);
      expect(page1.results).toHaveLength(5);
      expect(page1.nextPageToken).toBe('offline:5');
      expect(parseOfflinePageToken(page1.nextPageToken!)).toBe(5);

      const page2 = await searchPlacesOffline('咖啡馆', snapCenter, snapCenter, 'zh-Hans', 5, 5);
      expect(page2.results.length).toBeGreaterThan(0);
      expect(page2.results[0].placeId).not.toBe(page1.results[0].placeId);

      // Far center blocked unless allowAcrossSnapshot
      const farCenter = { lat: 31.2304, lng: 121.4737 };
      const blocked = await searchPlacesOffline('咖啡馆', farCenter, farCenter, 'zh-Hans');
      expect(blocked.results).toEqual([]);
      const allowed = await searchPlacesOffline('咖啡馆', farCenter, farCenter, 'zh-Hans', 5, 0, {
        allowAcrossSnapshot: true,
      });
      expect(allowed.results).toHaveLength(5);

      // Place detail & autocomplete
      const firstId = page1.results[0].placeId;
      const detail = await getPlaceDetailOffline(firstId);
      expect(detail?.placeId).toBe(firstId);

      const ac = await getAutocompleteOffline({
        input: '国家图书馆',
        locale: 'zh-Hans',
        placesOnly: true,
        limit: 1,
        requireOfflineCoordinates: true,
        allowSearchIndexFallback: true,
      });
      expect(ac.predictions).toHaveLength(1);

      // L2 place cache overrides autocomplete coordinate check within the same episode
      cachePlaceDetail({
        placeId: 'ChIJOVhLb4BR8DUR-HefplgvU7I',
        name: '中国国家图书馆',
        formattedAddress: '北京市海淀区',
        lat: 39.967,
        lng: 116.317,
        types: [],
        details: {},
      });
      const acWithL2 = await getAutocompleteOffline({
        input: '国家图书馆',
        locale: 'zh-Hans',
        placesOnly: true,
        limit: 1,
        requireOfflineCoordinates: true,
        allowSearchIndexFallback: true,
      });
      expect(acWithL2.predictions[0].place_id).toBe('ChIJOVhLb4BR8DUR-HefplgvU7I');

      // L2 search cache reuse within episode
      cachePlaceResults('custom_q', snapCenter, page1.results.slice(0, 2));
      const l2Hit = await searchPlacesOffline('custom_q', snapCenter, snapCenter, 'zh-Hans');
      expect(l2Hit.results).toHaveLength(2);

      // Route lookup via DeviceServer
      const palace = (realServer.runQuery(realSession, 'map', 'searchPlaces', {
        query: '故宫',
        limit: 5,
        allowAcrossSnapshot: true,
      }) as any).rows[0];
      expect(palace).toBeTruthy();

      const routeByQuery = realServer.runQuery(realSession, 'map', 'routeBetween', {
        originId: 'current',
        destId: palace.placeId,
        mode: 'DRIVING',
      }) as any;
      expect(routeByQuery?.mode).toBe('DRIVING');

      const offlineRoute = await getOfflineRoutePayload({
        origin: snapCenter,
        destination: { lat: palace.lat, lng: palace.lng },
        travelMode: 'DRIVING',
        locale: 'zh-Hans',
      });
      expect(offlineRoute?.mode).toBe('DRIVING');
      expect(typeof offlineRoute?.duration).toBe('string');

      // L2 route cache takes priority and clears on generation bump
      cacheRouteByKey(`current>${palace.placeId}>DRIVING`, {
        mode: 'DRIVING',
        duration: '99 分钟',
        distance: '1 公里',
        distance_meters: 1000,
        duration_seconds: 5940,
        encodedPolyline: null,
        endLocation: null,
        steps: [],
      });
      const cachedRoute = await getOfflineRoutePayload({
        origin: snapCenter,
        destination: { lat: palace.lat, lng: palace.lng },
        travelMode: 'DRIVING',
        locale: 'zh-Hans',
      });
      expect(cachedRoute?.duration).toBe('99 分钟');

      generation += 1;
      const afterReset = await getOfflineRoutePayload({
        origin: snapCenter,
        destination: { lat: palace.lat, lng: palace.lng },
        travelMode: 'DRIVING',
        locale: 'zh-Hans',
      });
      expect(afterReset?.duration).not.toBe('99 分钟');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('confirms Map cleanup: netFetch in placeSearch, no migrateLocalStorage, ActivityRouteHost in MapApp', () => {
    const placeSearchSrc = readFileSync(join(repoRoot, 'apps', 'Map', 'utils', 'placeSearch.ts'), 'utf8');
    expect(placeSearchSrc).toContain('netFetch(');
    expect(placeSearchSrc).not.toMatch(/\bawait\s+fetch\(/);

    const mapStateSrc = readFileSync(join(repoRoot, 'apps', 'Map', 'state.ts'), 'utf8');
    expect(mapStateSrc).not.toContain('migrateLocalStorage');

    const mapAppSrc = readFileSync(join(repoRoot, 'apps', 'Map', 'MapApp.tsx'), 'utf8');
    expect(mapAppSrc).toContain('<ActivityRouteHost');
    expect(mapAppSrc).not.toContain('<Routes>');

    const placeStoreSrc = readFileSync(join(repoRoot, 'apps', 'Map', 'utils', 'offlinePlaceStore.ts'), 'utf8');
    const routeStoreSrc = readFileSync(join(repoRoot, 'apps', 'Map', 'utils', 'offlineRouteStore.ts'), 'utf8');
    const spotLoaderSrc = readFileSync(join(repoRoot, 'apps', 'Spotify', 'data', 'loader.ts'), 'utf8');
    expect(placeStoreSrc).not.toContain('import.meta.url');
    expect(routeStoreSrc).not.toContain('import.meta.url');
    expect(spotLoaderSrc).not.toContain('import.meta.url');
  });
});
