import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DeviceServer, type Session } from '../device/engine';
import { createStateOnlyModule } from '../device/stateOnly';
import { createEbayModule } from '../apps/Ebay/device';

const root = path.resolve(__dirname, '..');
let server: DeviceServer;
let session: Session;
let generation = 0;
let queue: Promise<unknown> = Promise.resolve();

vi.mock('../os/device/DeviceClient', () => {
  const api = {
    getState: async (appId: string) => {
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
      const next = server.importState(session, appId, structuredClone(state));
      return { version: session.version, state: structuredClone(next) };
    },
    command: async (appId: string, name: string, args: unknown[], now: number) => {
      const res = server.runCommand(session, appId, name, structuredClone(args), { now });
      return structuredClone(res);
    },
    query: async (appId: string, name: string, args: Record<string, unknown>) =>
      structuredClone(server.runQuery(session, appId, name, structuredClone(args))),
  };
  return {
    DeviceClient: {
      generation: () => generation,
      sessionId: async () => session.id,
      hold: () => {},
      whenIdle: () => queue.then(() => {}),
      exclusive: <T,>(fn: (a: typeof api) => Promise<T>, origin = generation) => {
        const result = queue.then(async () => {
          if (origin !== generation) throw new Error('stale');
          return fn(api);
        });
        queue = result.catch(() => {});
        return result;
      },
      query: api.query,
    },
    DeviceStaleError: class extends Error {},
  };
});

const { createDeviceAppStore } = await import('../os/device/deviceStore');
const { useOsStateStore } = await import('../os/OsStateStore');
const { buildSimApi } = await import('../os/sim/simApi');

const alipayStore = createDeviceAppStore(
  'alipay',
  { balance: { total: 100023.46 }, notes: 'init' },
  { localKeys: [], syncSetState: true },
  () => ({}),
);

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

describe('__SIM__.setState transactional rollback', () => {
  beforeEach(async () => {
    generation += 1;
    server = new DeviceServer(root, undefined, createStateOnlyModule);
    server.register(createEbayModule());
    session = server.createSession();
    alipayStore.setState({ balance: { total: 100023.46 }, notes: 'init' });
    useOsStateStore.setState((s) => ({
      ...s,
      settings: {
        ...s.settings,
        global: { ...s.settings.global, wifiEnabled: true },
      },
    }));
    await alipayStore.ensureSynced(true);
    await ebayStore.ensureSynced(true);
  });

  it('rolls back sibling app and OS mutations when another app rejects an invalid field', async () => {
    const sim = buildSimApi();

    await expect(
      sim.setState({
        os: { settings: { global: { wifiEnabled: false } } },
        apps: {
          alipay: { balance: { total: 8765.43 } },
          ebay: { unsupportedField: 123 },
        },
      }),
    ).rejects.toThrow(/unsupported key\(s\): unsupportedField/);

    // Both browser mirrors and the device server session stay at the pre-patch state.
    expect(alipayStore.getState().balance.total).toBe(100023.46);
    expect((server.exportState(session, 'alipay') as { balance: { total: number } }).balance.total).toBe(100023.46);
    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(true);
  });

  it('commits all targets when every app and OS patch is valid', async () => {
    const sim = buildSimApi();

    await sim.setState({
      os: { settings: { global: { wifiEnabled: false } } },
      apps: {
        alipay: { balance: { total: 8765.43 } },
        ebay: { settings: { themeId: 'dark' } },
      },
    });

    expect(alipayStore.getState().balance.total).toBe(8765.43);
    expect((server.exportState(session, 'alipay') as { balance: { total: number } }).balance.total).toBe(8765.43);
    expect(ebayStore.getState().settings.themeId).toBe('dark');
    expect((server.exportState(session, 'ebay') as { settings: { themeId: string } }).settings.themeId).toBe('dark');
    expect(useOsStateStore.getState().settings.global.wifiEnabled).toBe(false);
  });
});
