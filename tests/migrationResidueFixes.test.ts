import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBilibiliModule } from '../apps/Bilibili/device';
import { createRailway12306Module } from '../apps/Railway12306/device';
import { createRedBookModule } from '../apps/RedBook/device';
import { createWeatherModule } from '../apps/Weather/device';
import { DeviceError, DeviceServer, type Session } from '../device/engine';
import { createStateOnlyModule } from '../device/stateOnly';

// Lightweight fixture root for RedBook + Bilibili so tests stay fast (<100ms).
const fixtureRoot = mkdtempSync(join(tmpdir(), 'mg-residue-fixes-'));
mkdirSync(join(fixtureRoot, 'apps', 'RedBook', 'data'), { recursive: true });
writeFileSync(
  join(fixtureRoot, 'apps', 'RedBook', 'data', 'users.json'),
  JSON.stringify([{ id: 'author_1', name: 'Author 1', avatar: '', followers: 1, following: 0 }]),
);
writeFileSync(
  join(fixtureRoot, 'apps', 'RedBook', 'data', 'notes.json'),
  JSON.stringify([{
    id: 'note_1',
    title: 'Seed Note',
    content: 'Body',
    authorId: 'author_1',
    images: [],
    likes: 1,
    collections: 0,
    comments: 0,
    commentList: [],
    createdAt: 1,
  }]),
);
mkdirSync(join(fixtureRoot, 'apps', 'Bilibili', 'data'), { recursive: true });
for (const [name, content] of Object.entries({
  'videos.json': [],
  'authors.json': {},
  'commenters.json': {},
  'recommend.json': [],
  'videoTags.json': {},
  'videoOnline.json': {},
  'videoComments.json': {},
  'rankings.json': {},
})) {
  writeFileSync(join(fixtureRoot, 'apps', 'Bilibili', 'data', name), JSON.stringify(content));
}

const repoRoot = process.cwd();

let weatherServer: DeviceServer;
let weatherSession: Session;
let fixtureServer: DeviceServer;
let fixtureSession: Session;
let generation = 0;
let queue: Promise<unknown> = Promise.resolve();
let commandDelayMs = 0;
let failPutForApp: string | null = null;
let failQueryOnce: { appId: string; status: number; message: string } | null = null;
let failQueryPermanent: { appId: string; status: number; message: string } | null = null;

function pickServer(appId: string): { server: DeviceServer; session: Session } {
  if (appId === 'redbook' || appId === 'bilibili') {
    return { server: fixtureServer, session: fixtureSession };
  }
  return { server: weatherServer, session: weatherSession };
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
      if (failPutForApp === appId) {
        throw new DeviceError(400, `rejected putState for ${appId}`);
      }
      const { server, session } = pickServer(appId);
      const next = server.importState(session, appId, structuredClone(state));
      return { version: session.version, state: structuredClone(next) };
    },
    command: async (appId: string, name: string, args: unknown[], now: number) => {
      if (commandDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, commandDelayMs));
      }
      const { server, session } = pickServer(appId);
      const res = server.runCommand(session, appId, name, structuredClone(args), { now });
      return structuredClone(res);
    },
    query: async (appId: string, name: string, args: Record<string, unknown>) => {
      if (failQueryOnce && failQueryOnce.appId === appId) {
        const err = failQueryOnce;
        failQueryOnce = null;
        throw Object.assign(new Error(err.message), { status: err.status });
      }
      if (failQueryPermanent && failQueryPermanent.appId === appId) {
        throw Object.assign(new Error(failQueryPermanent.message), { status: failQueryPermanent.status });
      }
      const { server, session } = pickServer(appId);
      return structuredClone(server.runQuery(session, appId, name, structuredClone(args)));
    },
  };
  return {
    DeviceClient: {
      generation: () => generation,
      sessionId: async () => `${weatherSession.id}:${generation}`,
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
      resetSession: async () => {
        generation += 1;
      },
    },
    DeviceStaleError: MockStaleError,
  };
});

const { createDeviceAppStore, deviceQueryFailures, waitForStateCommit } = await import('../os/device/deviceStore');
const { resetAllAppStores } = await import('../os/createAppStore');
const { useOsStateStore } = await import('../os/OsStateStore');
const { buildSimApi } = await import('../os/sim/simApi');
const { resetStateCore } = await import('../os/sim/simResetCore');
const { endPersistReset } = await import('../os/debouncedPersist');
const RandomService = await import('../os/RandomService');
const { getEffectiveBuildInfo, setBuildOverrides } = await import('../os/managers/registry');
const { ThemeService } = await import('../os/ThemeService');
const { createProviderStore } = await import('../os/providers/providerStore');
const { useWeatherStore } = await import('../apps/Weather/state');
const { findLibraryEntry } = await import('../apps/Weather/utils/weatherLibrary');
const { useRedBookStore } = await import('../apps/RedBook/state');
const { useBilibiliStore } = await import('../apps/Bilibili/state');
const { queryDirectTrains } = await import('../apps/Railway12306/services/trainService');
const { useCalculator2Store } = await import('../system/Calculator2/state');
const { preload: preloadCalculator2 } = await import('../system/Calculator2/data/loader');
const { useGalleryStore } = await import('../system/Gallery/state');
const { preload: preloadGallery } = await import('../system/Gallery/data/loader');
const { cachePlaceDetail, getPlaceDetailOffline } = await import('../apps/Map/utils/offlinePlaceStore');
const { cacheRouteByKey, getOfflineRoutePayload } = await import('../apps/Map/utils/offlineRouteStore');

// Register a test content provider for the single-target OS rollback check.
const testProvider = createProviderStore<{ items: string[] }>('test_rollback', { items: ['init'] });

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  generation += 1;
  commandDelayMs = 0;
  failPutForApp = null;
  failQueryOnce = null;
  failQueryPermanent = null;

  weatherServer = new DeviceServer(repoRoot, undefined, createStateOnlyModule);
  weatherServer.register(createWeatherModule());
  weatherServer.register(createRailway12306Module());
  weatherSession = weatherServer.createSession();

  fixtureServer = new DeviceServer(fixtureRoot, undefined, createStateOnlyModule);
  fixtureServer.register(createRedBookModule({ cdnBase: '/cdn', appAssetsBase: '/@app-assets/' }));
  fixtureServer.register(createBilibiliModule({ cdnBase: '/cdn' }));
  fixtureSession = fixtureServer.createSession();

  resetAllAppStores();
  useOsStateStore.setState((s) => ({
    ...s,
    settings: {
      ...s.settings,
      global: { ...s.settings.global, wifiEnabled: true },
    },
  }));
  await testProvider.ensureSynced(true);
});

describe('Weather syncSetState server adoption and query path', () => {
  it('adopts server-transformed bundlesByCityId and drops legacy weatherLibrary on __SIM__.setState', async () => {
    await useWeatherStore.ensureSynced(true);
    const sim = buildSimApi();
    const fakeBundle = {
      now: { obsTime: '2026-03-26T10:00+08:00', temp: '19', text: '晴', icon: '100' },
      daily: [],
      hourly: [],
      indices: [],
      warnings: [],
      airQuality: null,
      minutely: null,
    };

    await sim.setState({
      apps: {
        weather: {
          weatherLibrary: {
            beijing: {
              lonLat: '116.4074,39.9042',
              locationName: '北京',
              bundle: fakeBundle,
            },
          },
        },
      },
    });

    const mirror = useWeatherStore.getState() as Record<string, any>;
    expect(mirror.weatherLibrary).toBeUndefined();
    expect(mirror.bundlesByCityId.beijing).toMatchObject({
      lonLat: '116.4074,39.9042',
      locationName: '北京',
      bundle: { now: { temp: '19' } },
    });
    expect(weatherServer.exportState(weatherSession, 'weather')).toMatchObject({
      bundlesByCityId: { beijing: { bundle: { now: { temp: '19' } } } },
    });
  });

  it('adopts server-populated clock after __replace when mirror omitted clock', async () => {
    await useWeatherStore.ensureSynced(true);
    const prev = useWeatherStore.getState();
    const { clock: _omitted, ...withoutClock } = prev;
    useWeatherStore.setState({ ...withoutClock, selectedCityId: 'shanghai' }, true);
    await waitForStateCommit();

    expect(useWeatherStore.getState().selectedCityId).toBe('shanghai');
    expect(useWeatherStore.getState().clock).toBeDefined();
    expect(typeof useWeatherStore.getState().clock?.nowMs).toBe('number');
  });

  it('retries 409 uninitialized and records permanent failures for findLibraryEntry', async () => {
    await useWeatherStore.ensureSynced(true);
    failQueryOnce = {
      appId: 'weather',
      status: 409,
      message: 'app weather not initialized in session s0',
    };
    const entry = await findLibraryEntry('116.4074,39.9042', 'beijing');
    expect(entry).not.toBeNull();
    expect(deviceQueryFailures()).toEqual([]);

    failQueryPermanent = { appId: 'weather', status: 404, message: 'unknown query' };
    await expect(findLibraryEntry('116.4074,39.9042', 'beijing')).rejects.toThrow('unknown query');
    expect(deviceQueryFailures()).toContainEqual({ query: 'weather.entry', message: 'unknown query' });
  });
});

describe('RedBook and Bilibili optimistic settings toggles', () => {
  it('RedBook updateSettings applies optimistically so rapid toggles never send duplicate values', async () => {
    await useRedBookStore.ensureSynced(true);
    commandDelayMs = 15;
    const initial = Boolean(useRedBookStore.getState().settings.privacy.hideLocation);

    const p1 = useRedBookStore.getState().updateSettings('privacy', { hideLocation: !initial });
    // Mirror reflects first toggle synchronously before server answers.
    expect(useRedBookStore.getState().settings.privacy.hideLocation).toBe(!initial);

    const p2 = useRedBookStore.getState().updateSettings('privacy', {
      hideLocation: !useRedBookStore.getState().settings.privacy.hideLocation,
    });
    expect(useRedBookStore.getState().settings.privacy.hideLocation).toBe(initial);

    await Promise.all([p1, p2]);
    expect(useRedBookStore.getState().settings.privacy.hideLocation).toBe(initial);
    const exported = fixtureServer.exportState(fixtureSession, 'redbook') as { settings: { privacy: { hideLocation: boolean } } };
    expect(exported.settings.privacy.hideLocation).toBe(initial);
  });

  it('Bilibili setSetting applies optimistically so rapid toggles never send duplicate values', async () => {
    await useBilibiliStore.ensureSynced(true);
    commandDelayMs = 15;
    const initial = Boolean(useBilibiliStore.getState().settings.other.wifiPkg);

    const p1 = useBilibiliStore.getState().setSetting('other.wifiPkg', !initial);
    expect(useBilibiliStore.getState().settings.other.wifiPkg).toBe(!initial);

    const p2 = useBilibiliStore.getState().setSetting('other.wifiPkg', !useBilibiliStore.getState().settings.other.wifiPkg);
    expect(useBilibiliStore.getState().settings.other.wifiPkg).toBe(initial);

    await Promise.all([p1, p2]);
    expect(useBilibiliStore.getState().settings.other.wifiPkg).toBe(initial);
    const exported = fixtureServer.exportState(fixtureSession, 'bilibili') as { settings: { other: { wifiPkg: boolean } } };
    expect(exported.settings.other.wifiPkg).toBe(initial);
  });
});

describe('Frozen-clock unique IDs and 400 validation across device modules', () => {
  it('RedBook generates unique IDs for addComment, addNote, and sendMessage at identical frozen now', () => {
    fixtureServer.importState(fixtureSession, 'redbook', {
      user: { id: 'me', name: 'Me', avatar: '', followingIds: [], followerIds: [], commentIds: [], publishedNoteIds: [] },
      notes: {},
      comments: {},
      users: {},
      chats: [],
      notifications: [],
      history: [],
      searchHistory: [],
      hotSearch: [],
      guessYouLike: [],
      settings: {},
      storage: { cacheSizeBytes: 0 },
      publishDraft: { text: '', templateId: 'basic', title: '', images: [] },
    });

    const frozenNow = 1_700_000_000_000;
    fixtureServer.runCommand(fixtureSession, 'redbook', 'addComment', ['note_1', 'first'], { now: frozenNow });
    fixtureServer.runCommand(fixtureSession, 'redbook', 'addComment', ['note_1', 'second'], { now: frozenNow });
    const n1 = fixtureServer.runCommand(fixtureSession, 'redbook', 'addNote', [{ title: 'N1', content: 'c1', images: [] }], { now: frozenNow }).result;
    const n2 = fixtureServer.runCommand(fixtureSession, 'redbook', 'addNote', [{ title: 'N2', content: 'c2', images: [] }], { now: frozenNow }).result;
    fixtureServer.runCommand(fixtureSession, 'redbook', 'sendMessage', ['author_1', 'm1'], { now: frozenNow });
    fixtureServer.runCommand(fixtureSession, 'redbook', 'sendMessage', ['author_1', 'm2'], { now: frozenNow });

    const state = fixtureServer.exportState(fixtureSession, 'redbook') as any;
    expect(Object.keys(state.comments)).toEqual([`c_${frozenNow}`, `c_${frozenNow}_2`]);
    expect(state.comments[`c_${frozenNow}`].content).toBe('first');
    expect(state.comments[`c_${frozenNow}_2`].content).toBe('second');

    expect([n1, n2]).toEqual([`note_${frozenNow}`, `note_${frozenNow}_2`]);
    expect(Object.keys(state.notes)).toEqual([`note_${frozenNow}`, `note_${frozenNow}_2`]);

    const msgIds = state.chats[0].messages.map((m: { id: string }) => m.id);
    expect(msgIds).toEqual([`msg_${frozenNow}`, `msg_${frozenNow}_2`]);
  });

  it('Bilibili createFavFolder generates unique IDs at identical frozen now', () => {
    fixtureServer.importState(fixtureSession, 'bilibili', {
      user: { favoritesFolders: [] },
      settings: {},
    });

    const frozenNow = 1_700_000_000_000;
    const f1 = fixtureServer.runCommand(fixtureSession, 'bilibili', 'createFavFolder', ['Folder A'], { now: frozenNow }).result;
    const f2 = fixtureServer.runCommand(fixtureSession, 'bilibili', 'createFavFolder', ['Folder B'], { now: frozenNow }).result;
    const base = `fav_${frozenNow.toString(36)}`;
    expect([f1, f2]).toEqual([base, `${base}_2`]);
  });

  it('Railway12306 addInvoiceHeader generates unique IDs at frozen now and toggleSetting throws 400 on non-boolean', () => {
    weatherServer.importState(weatherSession, 'railway12306', {
      searchHistory: [],
      orders: [],
      passengers: [],
      settings: { autoRefresh: true, language: 'zh' },
      notificationsRead: [],
      lastQuerySummary: null,
      invoiceHeaders: [],
      invoiceEmail: '',
      userProfile: {},
      isLoggedIn: true,
      loginUser: null,
      auth: { accounts: [], loginAttempts: [] },
    });

    const frozenNow = 1_700_000_000_000;
    weatherServer.runCommand(weatherSession, 'railway12306', 'addInvoiceHeader', [{ name: 'Corp A', isDefault: false }], { now: frozenNow });
    weatherServer.runCommand(weatherSession, 'railway12306', 'addInvoiceHeader', [{ name: 'Corp B', isDefault: false }], { now: frozenNow });
    const state = weatherServer.exportState(weatherSession, 'railway12306') as { invoiceHeaders: Array<{ id: string }> };
    expect(state.invoiceHeaders.map((h) => h.id)).toEqual([`ih_${frozenNow}_2`, `ih_${frozenNow}`]);

    expect(() =>
      weatherServer.runCommand(weatherSession, 'railway12306', 'toggleSetting', ['language'], { now: frozenNow }),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });
});

describe('Single-target OS setState rollback (settings + 1 provider)', () => {
  it('rolls back OsStateStore when the single provider write rejects', async () => {
    const sim = buildSimApi();
    failPutForApp = 'provider_test_rollback';

    await expect(
      sim.setState({
        os: {
          settings: { global: { wifiEnabled: false } },
          providers: { test_rollback: { items: ['should-fail'] } },
        },
      }),
    ).rejects.toThrow('rejected putState for provider_test_rollback');

    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
    expect(testProvider.getState().items).toEqual(['init']);
  });
});

describe('Calculator2 and Gallery device stores', () => {
  it('preloads and syncs both stores while keeping Calculator2 state ephemeral in localKeys', async () => {
    await preloadCalculator2();
    await preloadGallery();

    expect(weatherServer.isInitialized(weatherSession, 'calculator2')).toBe(true);
    expect(weatherServer.isInitialized(weatherSession, 'gallery')).toBe(true);

    useCalculator2Store.getState().inputDigit('7');
    expect(useCalculator2Store.getState().formula).toBe('7');
    await waitForStateCommit();
    // All Calculator2 fields are localKeys, so session state remains empty {}.
    expect(weatherServer.exportState(weatherSession, 'calculator2')).toEqual({});
    expect(weatherServer.exportState(weatherSession, 'gallery')).toEqual({});

    resetAllAppStores();
    expect(useCalculator2Store.getState().formula).toBe('');
    expect(useCalculator2Store.getState().state).toBe('INPUT');
  });
});

describe('syncSetState concurrent edits, Railway12306 failures, and no-reload reset', () => {
  it('preserves localKeys and does not clobber concurrent local edits when server transforms __replace', async () => {
    const normalizingAppId = 'norm_sync_test';
    weatherServer.register({
      appId: normalizingAppId,
      loadCatalog: () => ({ collections: new Map(), extras: {} }),
      materialize() {},
      exportState: (ctx) => ctx.state,
      importState: (raw: any) => ({
        value: String(raw?.value ?? '').trim(),
        normalized: true,
      }),
      commands: {
        __replace(ctx, [next]: any[]) {
          ctx.state = { value: String(next?.value ?? '').trim(), normalized: true };
        },
      },
      queries: {},
    });
    const store = createDeviceAppStore<
      { value: string; normalized?: boolean; localDraft: string },
      Record<never, never>
    >(
      normalizingAppId,
      { value: '', localDraft: 'keep-me' },
      { localKeys: ['localDraft'], syncSetState: true },
      () => ({}),
    );
    await store.ensureSynced(true);

    commandDelayMs = 20;
    store.setState({ value: '  first  ' });
    await new Promise((r) => setTimeout(r, 5));
    // Concurrent server edit + local-only edit while first save is in flight.
    store.setState({ value: '  second  ', localDraft: 'updated-local' });
    await waitForStateCommit();

    expect(store.getState()).toMatchObject({
      value: 'second',
      normalized: true,
      localDraft: 'updated-local',
    });
  });

  it('records Railway12306 trainService device query failures via recordDeviceFailure', async () => {
    failQueryPermanent = { appId: 'railway12306', status: 404, message: 'catalog unavailable' };
    const result = await queryDirectTrains('上海', '南京', '2026-03-20');
    expect(result).toEqual({ trains: [] });
    expect(deviceQueryFailures()).toContainEqual({
      query: 'railway12306.directTrains',
      message: 'catalog unavailable',
    });
  });

  it('clears RandomService, managers/registry overrides, and ThemeService caches on no-reload resetStateCore()', async () => {
    const ls = new Map<string, string>();
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => void ls.set(k, String(v)),
      removeItem: (k: string) => void ls.delete(k),
      clear: () => ls.clear(),
    });
    const manifestPayload = {
      version: 1,
      defaultThemeId: 'default_theme',
      themes: [
        { id: 'default_theme', title: 'Default', author: 'OS', description: '', price: 0, version: '1', assemblyId: null, previews: [], builtInPreviews: [], subResources: [] },
        { id: 'alt_theme', title: 'Alt', author: 'OS', description: '', price: 0, version: '1', assemblyId: null, previews: [], builtInPreviews: [], subResources: [] },
      ],
    };
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(manifestPayload),
    })));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      RandomService.setSeed(98765);
      expect(RandomService.getSeed()).toBe(98765);

      const defaultModel = getEffectiveBuildInfo().model;
      setBuildOverrides({ model: 'Custom Test Phone' });
      expect(getEffectiveBuildInfo().model).toBe('Custom Test Phone');

      await ThemeService.init();
      await ThemeService.applyTheme('alt_theme');
      expect(ThemeService.getCurrentThemeId()).toBe('alt_theme');

      await resetStateCore();

      expect(RandomService.getSeed()).toBe(RandomService.DEFAULT_SEED);
      expect(getEffectiveBuildInfo().model).toBe(defaultModel);
      expect(ThemeService.getCurrentThemeId()).toBe('default_theme');
    } finally {
      endPersistReset();
      RandomService._resetForTests();
      vi.stubGlobal('fetch', origFetch);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe('Map offline caches stay in-memory and reset across episodes', () => {
  it('caches place details and routes without touching localStorage and clears on generation change', async () => {
    const lsSpy = vi.fn(() => {
      throw new Error('localStorage must not be called');
    });
    vi.stubGlobal('localStorage', {
      getItem: lsSpy,
      setItem: lsSpy,
      removeItem: lsSpy,
      clear: lsSpy,
    });
    try {
      cachePlaceDetail({
        placeId: 'ep_place_1',
        name: 'Episode Place',
        formattedAddress: 'Addr',
        lat: 39.967,
        lng: 116.317,
        types: [],
        details: { test: true },
      });
      const cached = await getPlaceDetailOffline('ep_place_1');
      expect(cached?.placeId).toBe('ep_place_1');

      cacheRouteByKey('current>ep_place_1>WALKING', {
        mode: 'WALKING',
        duration: '5 分钟',
        distance: '400 米',
        distance_meters: 400,
        duration_seconds: 300,
        encodedPolyline: null,
        endLocation: { lat: 39.967, lng: 116.317 },
        steps: [],
      });
      expect(lsSpy).not.toHaveBeenCalled();

      // Advancing DeviceClient generation (episode reset) clears both in-memory caches.
      generation += 1;
      expect(await getPlaceDetailOffline('ep_place_1')).toBeNull();
      // Route lookup won't crash and won't call localStorage either.
      expect(await getOfflineRoutePayload({
        origin: { lat: 0, lng: 0 },
        destination: { lat: 0, lng: 0 },
        travelMode: 'WALKING',
        locale: 'zh-Hans',
      })).toBeNull();
      expect(lsSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
