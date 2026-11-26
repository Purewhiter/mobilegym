import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEbayModule } from '../apps/Ebay/device';
import { DeviceError, DeviceServer, type Session } from '../device/engine';
import { createFsModule, type FsNode } from '../device/fs';
import { createStateOnlyModule } from '../device/stateOnly';

// Lightweight sdcard fixture for fast end-to-end FS + OS session tests.
const fixtureRoot = mkdtempSync(join(tmpdir(), 'mg-os-storage-'));
mkdirSync(join(fixtureRoot, 'public', 'sdcard', 'DCIM', 'Camera'), { recursive: true });
mkdirSync(join(fixtureRoot, 'public', 'sdcard', 'Documents'), { recursive: true });
writeFileSync(join(fixtureRoot, 'public', 'sdcard', 'DCIM', 'Camera', 'IMG_20260320_101500.jpg'), 'seed-jpeg-bytes');
writeFileSync(join(fixtureRoot, 'public', 'sdcard', 'Documents', 'readme.txt'), 'seed-readme');

const repoRoot = process.cwd();

let server: DeviceServer;
let ebayServer: DeviceServer;
let session: Session;
let ebaySession: Session;
let generation = 0;
let queue: Promise<unknown> = Promise.resolve();
const held = new Set<Promise<unknown>>();
let failNextPutFor: string | null = null;
let failPermanentPutFor: string | null = null;

class MockStaleError extends Error {}

function pick(appId: string): { s: DeviceServer; sess: Session } {
  if (appId === 'ebay') return { s: ebayServer, sess: ebaySession };
  return { s: server, sess: session };
}

vi.mock('../os/device/DeviceClient', () => {
  const api = {
    getState: async (appId: string, options?: { mirror?: boolean }) => {
      const { s, sess } = pick(appId);
      if (!s.isInitialized(sess, appId)) {
        return { initialized: false, version: sess.version, state: null };
      }
      return {
        initialized: true,
        version: sess.version,
        state: structuredClone(s.exportState(sess, appId, options?.mirror ? { forMirror: true } : undefined)),
      };
    },
    putState: async (appId: string, state: unknown) => {
      if (failNextPutFor === appId) {
        failNextPutFor = null;
        throw new DeviceError(503, `transient put failure for ${appId}`);
      }
      if (failPermanentPutFor === appId) {
        throw new DeviceError(503, `permanent put failure for ${appId}`);
      }
      const { s, sess } = pick(appId);
      const next = s.importState(sess, appId, structuredClone(state));
      return { version: sess.version, state: structuredClone(next) };
    },
    command: async (appId: string, name: string, args: unknown[], now: number) => {
      const { s, sess } = pick(appId);
      return structuredClone(s.runCommand(sess, appId, name, structuredClone(args), { now }));
    },
    query: async (appId: string, name: string, args: Record<string, unknown>) => {
      const { s, sess } = pick(appId);
      return structuredClone(s.runQuery(sess, appId, name, structuredClone(args)));
    },
  };

  return {
    DeviceClient: {
      generation: () => generation,
      sessionId: async () => session.id,
      currentSessionId: () => session.id,
      blobUrl: (blobId: string) => `/__device/sessions/${session.id}/blobs/${blobId}`,
      putBlob: async (blob: Blob) => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const type = blob.type || 'application/octet-stream';
        const id = session.putBlob(bytes, type);
        return { id, size: bytes.length, type };
      },
      hold: (work: Promise<unknown>) => {
        const settle = () => {
          held.delete(tracked);
        };
        const tracked = Promise.resolve(work).then(settle, settle);
        held.add(tracked);
      },
      whenIdle: async () => {
        while (true) {
          await queue.catch(() => {});
          if (held.size === 0) break;
          await Promise.allSettled([...held]);
        }
      },
      getState: (appId: string, options?: { mirror?: boolean }) => api.getState(appId, options),
      putState: (appId: string, state: unknown) => api.putState(appId, state),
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
        session = server.createSession();
        ebaySession = ebayServer.createSession();
      },
    },
    DeviceStaleError: MockStaleError,
  };
});

const { createDeviceAppStore, waitForStateCommit } = await import('../os/device/deviceStore');
const { ensureOsStoresSynced, resetAllOsStores } = await import('../os/createOsStore');
const { useOsStateStore } = await import('../os/OsStateStore');
const { ClipboardService } = await import('../os/ClipboardService');
const { loadLauncherLayout, saveLauncherLayout, useLauncherStore } = await import('../os/launcher/storage');
const { readLauncherSummary } = await import('../os/sim/launcherSnapshot');
const { ThemeService } = await import('../os/ThemeService');
const RandomService = await import('../os/RandomService');
const {
  getEffectiveBuildInfo,
  getEffectiveTelephony,
  setBuildOverrides,
  setTelephonyOverrides,
} = await import('../os/managers/registry');
const { VarContext } = await import('../os/wmr/engine/variables');
const LocationService = await import('../os/LocationService');
const NetworkService = await import('../os/NetworkService');
const FileSystemService = await import('../os/FileSystemService');
const { buildSimApi } = await import('../os/sim/simApi');
const { resetStateCore } = await import('../os/sim/simResetCore');

// Register minimal eBay mirror store to verify cross-target transactional rollback with os.fileSystem.
const ebayStore = createDeviceAppStore(
  'ebay',
  {
    recentSearches: [],
    settings: { themeId: 'light' },
    search: {
      current: { query: '', sortOption: 'bestMatch', conditions: [], firstTotalCents: null },
      history: [],
      lastCompare: null,
    },
  },
  { localKeys: [] },
  () => ({}),
);

let lsSpy: ReturnType<typeof vi.fn>;

function installStrictNoLocalStorage() {
  lsSpy = vi.fn(() => {
    throw new Error('localStorage must not be accessed by OS layer');
  });
  const fakeStorage = {
    getItem: lsSpy,
    setItem: lsSpy,
    removeItem: lsSpy,
    clear: lsSpy,
    key: lsSpy,
    length: 0,
  };
  vi.stubGlobal('localStorage', fakeStorage);
  vi.stubGlobal('window', {
    localStorage: fakeStorage,
    location: { origin: 'http://127.0.0.1:4182', reload: vi.fn() },
  });
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  installStrictNoLocalStorage();
  generation += 1;
  failNextPutFor = null;
  failPermanentPutFor = null;

  server = new DeviceServer(fixtureRoot, undefined, createStateOnlyModule);
  server.register(createFsModule());
  session = server.createSession();

  ebayServer = new DeviceServer(repoRoot, undefined, createStateOnlyModule);
  ebayServer.register(createEbayModule());
  ebaySession = ebayServer.createSession();

  resetAllOsStores();
  await FileSystemService.clearFileSystemDB();
  await ebayStore.ensureSynced(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OS persistent stores backed by DeviceServer session (zero localStorage)', () => {
  it('syncs, saves, reloads, and resets OsStateStore, Clipboard, Launcher, Theme, Random, Overrides, and WMR vars', async () => {
    const origFetch = globalThis.fetch;
    const manifestPayload = {
      version: 1,
      defaultThemeId: 'theme_default',
      themes: [
        { id: 'theme_default', title: 'Default', author: 'OS', description: '', price: 0, version: '1', assemblyId: null, previews: [], builtInPreviews: [], subResources: [] },
        { id: 'theme_night', title: 'Night', author: 'OS', description: '', price: 0, version: '1', assemblyId: null, previews: [], builtInPreviews: [], subResources: [] },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(manifestPayload),
    })));

    try {
      // 1) Write to every persistent OS store synchronously.
      useOsStateStore.setState((draft) => {
        draft.settings.global.wifiEnabled = false;
        draft.preferences.custom_flag = 'enabled';
      });
      ClipboardService.copyText('device-session-clip', 'notes');

      const layout = loadLauncherLayout([]);
      const updatedWallpaper = { kind: 'image' as const, imageUrl: '/cdn/wallpapers/default/light_sky.svg' };
      saveLauncherLayout({ ...layout, wallpaper: updatedWallpaper });
      expect(readLauncherSummary()?.wallpaper).toEqual(updatedWallpaper);

      await ThemeService.init();
      await ThemeService.applyTheme('theme_night');

      RandomService.setSeed(2026);
      const draw1 = RandomService.base36(RandomService.nextStream('os.test'), 8);

      setBuildOverrides({ model: 'SessionPhone X' });
      setTelephonyOverrides({ defaultDataSim: 2 });

      const wmrCtx1 = new VarContext('clock_widget');
      wmrCtx1.persistVar('counter', 7);

      // Flush all OS store writes via waitForStateCommit().
      await waitForStateCommit();

      // Verify DeviceServer session holds all OS stateOnly slots.
      expect((server.exportState(session, 'os_state') as any).settings.global.wifiEnabled).toBe(false);
      expect((server.exportState(session, 'os_clipboard') as any).current.content).toBe('device-session-clip');
      expect((server.exportState(session, 'os_launcher') as any).layout.wallpaper).toEqual(updatedWallpaper);
      expect((server.exportState(session, 'os_theme') as any).active.themeId).toBe('theme_night');
      expect((server.exportState(session, 'os_random') as any).seed).toBe(2026);
      expect((server.exportState(session, 'os_overrides') as any).build.model).toBe('SessionPhone X');
      expect((server.exportState(session, 'os_wmr_vars') as any).namespaces['wmr_persist_v1:clock_widget'].counter).toBe(7);

      // 2) Simulate a page reload on the SAME DeviceServer session:
      //    wipe all in-memory mirrors, then re-hydrate via ensureOsStoresSynced().
      resetAllOsStores();
      expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
      expect(ClipboardService.getText()).toBeNull();
      expect(useLauncherStore.getState().layout).toBeNull();
      expect(RandomService.getSeed()).toBe(RandomService.DEFAULT_SEED);
      expect(getEffectiveBuildInfo().model).not.toBe('SessionPhone X');

      await ensureOsStoresSynced(true);
      await ThemeService.init();

      expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(false);
      expect(useOsStateStore.getState().preferences.custom_flag).toBe('enabled');
      expect(ClipboardService.getText()).toBe('device-session-clip');
      expect(readLauncherSummary()?.wallpaper).toEqual(updatedWallpaper);
      expect(ThemeService.getCurrentThemeId()).toBe('theme_night');
      expect(RandomService.getSeed()).toBe(2026);
      expect(RandomService.base36(RandomService.nextStream('os.test'), 8)).not.toBe(draw1);
      expect(getEffectiveBuildInfo().model).toBe('SessionPhone X');
      expect(getEffectiveTelephony().defaultDataSim).toBe(2);

      const wmrCtx2 = new VarContext('clock_widget');
      // Restored persisted var is loaded into VarContext on construction.
      expect((wmrCtx2 as any).persistStore.get('counter')).toBe(7);

      // 3) Full episode reset via resetStateCore(): new empty session + defaults.
      await resetStateCore();
      expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
      expect(ClipboardService.getText()).toBeNull();
      expect(readLauncherSummary()).toBeNull();
      expect(ThemeService.getCurrentThemeId()).toBe('theme_default');
      expect(RandomService.getSeed()).toBe(RandomService.DEFAULT_SEED);
      expect(getEffectiveBuildInfo().model).not.toBe('SessionPhone X');

      expect(lsSpy).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('fetch', origFetch);
    }
  });

  it('retries a transiently failed OS store save during waitForStateCommit and fails on permanent errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failNextPutFor = 'os_clipboard';
    ClipboardService.copyText('retry-me');
    // Wait for initial failed attempt, then verify waitForStateCommit retries and succeeds.
    await new Promise((r) => setTimeout(r, 15));
    await expect(waitForStateCommit()).resolves.toBeUndefined();
    expect((server.exportState(session, 'os_clipboard') as any).current.content).toBe('retry-me');

    failPermanentPutFor = 'os_clipboard';
    ClipboardService.copyText('cannot-save');
    await expect(waitForStateCommit()).rejects.toThrow(/os_clipboard/);
    expect(lsSpy).not.toHaveBeenCalled();
  });
});

describe('Generation-scoped in-memory OS caches (LocationService & NetworkService)', () => {
  it('caches LocationService.reverseGeocode in memory per generation and invalidates on generation bump', async () => {
    vi.stubEnv('VITE_AMAP_API_KEY', 'test-amap-key');

    let fetchCount = 0;
    const fetchMock = vi.fn(async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          status: '1',
          info: 'OK',
          infocode: '10000',
          regeocode: {
            formatted_address: `Addr #${fetchCount}`,
            addressComponent: { province: '北京市', city: [], district: '海淀区' },
          },
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = await LocationService.reverseGeocode(39.9042, 116.4074);
    const second = await LocationService.reverseGeocode(39.9042, 116.4074);
    expect(first.formattedAddress).toBe('Addr #1');
    expect(second.formattedAddress).toBe('Addr #1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Episode reset bumps DeviceClient.generation() -> cache invalidated immediately.
    generation += 1;
    const third = await LocationService.reverseGeocode(39.9042, 116.4074);
    expect(third.formattedAddress).toBe('Addr #2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lsSpy).not.toHaveBeenCalled();
  });

  it('scopes NetworkService gateway session IDs per generation without touching localStorage', async () => {
    const seenSessionIds: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.['x-gw-session']) seenSessionIds.push(headers['x-gw-session']);
      return { ok: true, status: 200, statusText: 'OK', text: async () => 'ok' };
    }));

    await NetworkService.netText('https://example.com/a');
    await NetworkService.netText('https://example.com/b');
    expect(seenSessionIds).toHaveLength(2);
    expect(seenSessionIds[0]).toBe(seenSessionIds[1]);

    generation += 1;
    await NetworkService.netText('https://example.com/c');
    expect(seenSessionIds).toHaveLength(3);
    expect(seenSessionIds[2]).not.toBe(seenSessionIds[0]);
    expect(lsSpy).not.toHaveBeenCalled();
  });
});

describe('os.fileSystem export/restore via __SIM__.setState and transactional rollback', () => {
  it('exports and restores files including binary blobs across sessions via __SIM__.exportState and __SIM__.setState', async () => {
    const sim = buildSimApi();
    await FileSystemService.initFileSystem();

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
    await FileSystemService.writeFile('/sdcard/Documents/receipt.bin', new Blob([payload], { type: 'application/octet-stream' }), {
      mimeType: 'application/octet-stream',
      createdAt: 12_345,
      modifiedAt: 12_345,
    });
    await FileSystemService.deleteNode('/sdcard/Documents/readme.txt');
    await FileSystemService.moveNode('/sdcard/DCIM/Camera/IMG_20260320_101500.jpg', '/sdcard/Documents/moved.jpg');

    const exported = await sim.exportState();
    const fsSnapshot = exported.os.fileSystem as {
      nodes: FsNode[];
      timeZone?: string;
      blobs?: Record<string, { type: string; dataBase64: string }>;
    };
    const receiptMeta = fsSnapshot.nodes.find((n) => n.path === '/sdcard/Documents/receipt.bin');
    expect(receiptMeta?.content).toHaveProperty('blob');
    const blobId = (receiptMeta!.content as { blob: string }).blob;
    expect(fsSnapshot.blobs?.[blobId]).toBeDefined();

    // Reset to a brand new empty DeviceServer session, then restore via __SIM__.setState.
    await resetStateCore();
    expect(FileSystemService.exists('/sdcard/Documents/receipt.bin')).toBe(false);
    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(true);

    await sim.setState({ os: { fileSystem: fsSnapshot } }, { deep: false });

    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(false);
    expect(FileSystemService.exists('/sdcard/Documents/moved.jpg')).toBe(true);
    expect(FileSystemService.exists('/sdcard/Documents/receipt.bin')).toBe(true);
    expect(FileSystemService.getFileUri('/sdcard/Documents/moved.jpg')).toContain('/sdcard/DCIM/Camera/IMG_20260320_101500.jpg');
    expect(Array.from(session.blobs.get(blobId)?.data ?? [])).toEqual(Array.from(payload));
    expect(lsSpy).not.toHaveBeenCalled();
  });

  it('recovers preset seed content refs when restoring a metadata-only __SIM__.getState().os.fileSystem snapshot', async () => {
    const sim = buildSimApi();
    await FileSystemService.initFileSystem();
    await FileSystemService.deleteNode('/sdcard/Documents/readme.txt');

    // Synchronous getState() strips `content`; restoring it in a fresh session still keeps seed photo readable.
    const metaOnlyFs = sim.getState().os.fileSystem as Record<string, unknown>;

    await resetStateCore();
    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(true);

    await sim.setState({ os: { fileSystem: metaOnlyFs } }, { deep: false });
    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(false);
    expect(FileSystemService.getFileUri('/sdcard/DCIM/Camera/IMG_20260320_101500.jpg')).toContain(
      '/sdcard/DCIM/Camera/IMG_20260320_101500.jpg',
    );
  });

  it('rolls back OsStateStore when os.fileSystem restore rejects an invalid blob reference', async () => {
    const sim = buildSimApi();
    await FileSystemService.initFileSystem();
    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);

    await expect(
      sim.setState({
        os: {
          settings: { global: { wifiEnabled: false } },
          fileSystem: {
            timeZone: 'UTC',
            nodes: [
              {
                id: 'orphan_1',
                name: 'orphan.bin',
                type: 'file',
                parentId: 'root',
                path: '/sdcard/orphan.bin',
                size: 4,
                createdAt: 1,
                modifiedAt: 1,
                storage: 'device',
                content: { blob: 'missing_blob_id' },
              },
            ],
          },
        },
      }),
    ).rejects.toThrow(/unknown blob missing_blob_id/);

    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
    expect(FileSystemService.exists('/sdcard/orphan.bin')).toBe(false);
    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(true);
  });

  it('rolls back os.fileSystem (including restored blob bytes) and OS settings when a sibling app patch fails', async () => {
    const sim = buildSimApi();
    await FileSystemService.initFileSystem();

    const originalBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
    const written = await FileSystemService.writeFile(
      '/sdcard/Documents/keep.bin',
      new Blob([originalBytes], { type: 'application/octet-stream' }),
      { mimeType: 'application/octet-stream' },
    );
    const writtenNode = (await FileSystemService.exportFileSystemSnapshot()).nodes.find((n) => n.id === written.id)!;
    const blobId = (writtenNode.content as { blob: string }).blob;
    expect(session.blobs.has(blobId)).toBe(true);

    // Replacement FS snapshot omits keep.bin (which triggers blob GC on server if not rolled back).
    const replacementFs = {
      timeZone: 'UTC',
      nodes: [
        {
          id: 'root',
          name: '/',
          type: 'directory',
          parentId: null,
          path: '/',
          size: 0,
          createdAt: 1,
          modifiedAt: 1,
          storage: 'memory',
        },
      ],
    };

    await expect(
      sim.setState({
        os: {
          settings: { global: { wifiEnabled: false } },
          fileSystem: replacementFs,
        },
        apps: {
          ebay: { unsupportedField: 999 },
        },
      }),
    ).rejects.toThrow(/unsupported key\(s\): unsupportedField/);

    // OS settings, FS mirror, FS server tree, AND blob bytes are all rolled back intact.
    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
    expect(FileSystemService.exists('/sdcard/Documents/keep.bin')).toBe(true);
    expect(FileSystemService.exists('/sdcard/Documents/readme.txt')).toBe(true);
    expect(Array.from(session.blobs.get(blobId)?.data ?? [])).toEqual(Array.from(originalBytes));
    expect(lsSpy).not.toHaveBeenCalled();
  });
});
