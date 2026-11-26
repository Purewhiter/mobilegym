import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let generation = 0;
let queue: Promise<unknown> = Promise.resolve();
const sessionStates = new Map<string, Record<string, unknown>>();

class MockStaleError extends Error {}

vi.mock('../os/device/DeviceClient', () => {
  const api = {
    getState: async (appId: string) => ({
      initialized: sessionStates.has(appId),
      version: 1,
      state: sessionStates.has(appId) ? structuredClone(sessionStates.get(appId)) : null,
    }),
    putState: async (appId: string, state: Record<string, unknown>) => {
      sessionStates.set(appId, structuredClone(state));
      return { version: 1, state: structuredClone(state) };
    },
    command: async () => ({ version: 1, state: {}, result: undefined }),
    query: async () => undefined,
  };
  return {
    DeviceClient: {
      generation: () => generation,
      sessionId: async () => `s${generation}`,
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
      resetSession: async () => {
        generation += 1;
        sessionStates.clear();
      },
    },
    DeviceStaleError: MockStaleError,
  };
});

const Random = await import('../os/RandomService');
const { waitForStateCommit } = await import('../os/device/deviceStore');

describe('RandomService', () => {
  beforeEach(() => {
    generation += 1;
    sessionStates.clear();
    Random._resetForTests();
  });

  afterEach(() => {
    Random._resetForTests();
  });

  it('keyed streams depend only on seed and key, not on draw order', () => {
    Random.setSeed(42);
    const a = Random.stream('seat|order-1')();
    Random.next('noise');
    Random.stream('seat|order-2')();
    expect(Random.stream('seat|order-1')()).toBe(a);

    Random.setSeed(43);
    expect(Random.stream('seat|order-1')()).not.toBe(a);
  });

  it('scope sequences repeat for the same seed and restart when the seed changes', () => {
    Random.setSeed(7);
    const first = [Random.next('ids'), Random.next('ids'), Random.next('ids')];
    expect(new Set(first).size).toBe(3);

    Random.setSeed(8);
    Random.setSeed(7);
    expect([Random.next('ids'), Random.next('ids'), Random.next('ids')]).toEqual(first);
  });

  it('setting the same seed again does not restart sequences (no id reuse)', () => {
    Random.setSeed(5);
    const a = Random.next('ids');
    Random.setSeed(5);
    expect(Random.next('ids')).not.toBe(a);
  });

  it('counters survive a page reload via the device session, so new ids never repeat earlier ones', async () => {
    Random.setSeed(11);
    const before = Random.base36(Random.nextStream('notes.note'), 8);
    await waitForStateCommit();
    expect(sessionStates.has('os_random')).toBe(true);

    // Simulate a page reload on the same device session: in-memory state gone, session kept.
    Random._resetForTests();
    await Random.ensureRandomSynced(true);
    expect(Random.getSeed()).toBe(11);
    const after = Random.base36(Random.nextStream('notes.note'), 8);
    expect(after).not.toBe(before);

    // Simulate __SIM__.reset(): new empty session, seed returns to DEFAULT_SEED.
    generation += 1;
    sessionStates.clear();
    Random._resetForTests();
    await Random.ensureRandomSynced(true);
    expect(Random.getSeed()).toBe(Random.DEFAULT_SEED);
  });

  it('volatile draws match next() for the same scope and never touch session storage', async () => {
    Random.setSeed(9);
    await waitForStateCommit();
    sessionStates.clear();

    const volatile = [
      Random.nextVolatile('wmr.rand'),
      Random.nextVolatile('wmr.rand'),
      Random.nextVolatile('wmr.rand'),
    ];
    await waitForStateCommit();
    expect(sessionStates.size).toBe(0);

    Random._resetForTests();
    Random.setSeed(9);
    expect([Random.next('wmr.rand'), Random.next('wmr.rand'), Random.next('wmr.rand')]).toEqual(volatile);
  });

  it('helpers stay in range', () => {
    const rng = Random.stream('helpers');
    for (let i = 0; i < 200; i++) {
      const v = Random.int(rng, 3, 7);
      expect(v).toBeGreaterThanOrEqual(3);
      expect(v).toBeLessThan(7);
    }
    expect(Random.digits(Random.stream('d'), 6)).toMatch(/^\d{6}$/);
    expect(Random.base36(Random.stream('b'), 9)).toMatch(/^[0-9a-z]{9}$/);
    expect(Random.shuffle(Random.stream('s'), [1, 2, 3, 4, 5]).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
