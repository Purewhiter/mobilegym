import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import { DeviceClient, DeviceStaleError } from './device/DeviceClient';
import { mergeIntoDraft } from './utils/statePatch';

type WritableState = Record<string, any>;
export type OsBoundStore<S extends WritableState> = UseBoundStore<StoreApi<S>> & {
  ensureSynced: (force?: boolean) => Promise<void>;
  resetLocal: () => void;
};
type BoundStore<S extends WritableState> = UseBoundStore<StoreApi<S>>;

export interface CreateOsStoreOptions<S extends WritableState> {
  /** DeviceServer stateOnly slot id (normalized to `/^[a-z][a-z0-9_]{0,63}$/`). */
  persistName?: string;
  registerToServiceRegistry?: boolean;
  useImmer?: boolean;
  validate?: (raw: unknown, defaults: S) => S;
  /** Optional fresh default factory for resets (otherwise clones `defaultState`). */
  resetState?: () => S;
  /** Optional callback invoked after an in-memory reset. */
  onReset?: () => void;
}

// ---------------------------------------------------------------------------
// Internal store registries
// ---------------------------------------------------------------------------

interface RegisteredStore {
  name: string;
  getState: () => any;
  reset: () => void;
}

interface DeviceOsStoreEntry {
  sessionKey: string;
  ensureSynced: (force?: boolean) => Promise<void>;
  retrySave: () => void;
  isDirty: () => boolean;
  resetLocal: () => void;
}

const _registry = new Map<string, RegisteredStore>();
const _providerRegistry = new Map<string, RegisteredStore>();
const _deviceOsStores = new Map<string, DeviceOsStoreEntry>();

/**
 * Reset all OS stores (service-registered, persistent device-backed OS stores,
 * and content providers) back to defaults in memory without scheduling saves.
 */
export function resetAllOsStores(): void {
  for (const entry of _registry.values()) {
    try {
      entry.reset();
    } catch (err) {
      console.error(`[OsStoreRegistry] reset failed: ${entry.name}`, err);
    }
  }
  for (const entry of _deviceOsStores.values()) {
    try {
      entry.resetLocal();
    } catch (err) {
      console.error(`[OsStoreRegistry] device OS store reset failed: ${entry.sessionKey}`, err);
    }
  }
  for (const entry of _providerRegistry.values()) {
    try {
      entry.reset();
    } catch (err) {
      console.error(`[OsStoreRegistry] provider reset failed: ${entry.name}`, err);
    }
  }
}

/**
 * Hydrate all persistent OS stores from the active DeviceServer session (once
 * per session generation unless `force` is true).
 */
export async function ensureOsStoresSynced(force = false): Promise<void> {
  await Promise.all([..._deviceOsStores.values()].map((entry) => entry.ensureSynced(force)));
}

/** Trigger retries for any persistent OS stores that still have unsaved writes. */
export function flushDirtyOsStores(): void {
  for (const entry of _deviceOsStores.values()) {
    if (entry.isDirty()) entry.retrySave();
  }
}

/** Session keys of persistent OS stores that still have uncommitted local writes. */
export function getDirtyOsStoreIds(): string[] {
  return [..._deviceOsStores.values()]
    .filter((entry) => entry.isDirty())
    .map((entry) => entry.sessionKey);
}

export function snapshotOsStores(): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [name, entry] of _registry) {
    try {
      out[name] = entry.getState();
    } catch (err) {
      console.error(`[OsStoreRegistry] snapshot failed: ${name}`, err);
    }
  }
  return out;
}

export function snapshotProviders(): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [name, entry] of _providerRegistry) {
    try {
      out[name] = entry.getState();
    } catch (err) {
      console.error(`[OsStoreRegistry] provider snapshot failed: ${name}`, err);
    }
  }
  return out;
}

/** Patches a provider whose data lives in the device session (os/providers/providerStore.ts). */
type ProviderSetter = (applyPatch: (current: Record<string, any>) => Record<string, any>) => Promise<void>;
const _providerSetters = new Map<string, ProviderSetter>();

/**
 * List a provider store created elsewhere (device-backed: its data is in the
 * device session). It takes part in `os.providers` snapshots, resets and
 * patches like one made by `createOsStore`.
 */
export function registerProviderStore(
  key: string,
  store: { getState: () => any },
  reset: () => void,
  setter: ProviderSetter,
): void {
  _providerRegistry.set(key, { name: key, getState: store.getState, reset });
  _providerSetters.set(key, setter);
}

export interface ProviderPatchTask {
  name: string;
  promise: Promise<void>;
  rollback: () => Promise<void>;
}

export interface ProviderPatchResult {
  patched: string[];
  pending: Promise<void>[];
  tasks: ProviderPatchTask[];
  rollbackSync: () => string[];
}

function stripStateFunctions(state: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(state)) {
    if (typeof v !== 'function') out[k] = v;
  }
  return out;
}

/**
 * Merge `patch` into the named providers. `patched`: the ones changed at once
 * (the caller tells their observers). `pending`: for providers kept in the
 * device session, promises that resolve once the session holds the patch; they
 * sync with it first, so the patch lands on real data, and tell their observers
 * themselves. `tasks` and `rollbackSync` let multi-target `setState` restore
 * prior provider state if another target in the same patch fails.
 */
export function patchProviders(patch: Record<string, any>, deep: boolean): ProviderPatchResult {
  const pending: Promise<void>[] = [];
  const tasks: ProviderPatchTask[] = [];

  for (const [providerName, providerPatch] of Object.entries(patch)) {
    if (providerPatch === undefined || providerPatch === null) continue;
    const setter = _providerSetters.get(providerName);
    if (!setter) {
      console.warn(`[patchProviders] unknown provider '${providerName}', registered:`, [..._providerRegistry.keys()]);
      continue;
    }
    const entry = _providerRegistry.get(providerName);
    const prev = entry ? cloneState(stripStateFunctions(entry.getState())) : null;
    const promise = setter((current) => {
      if (!deep) return providerPatch;
      // Same merge as app patches, including `arr[field=value]` / `arr[]` keys.
      const merged = structuredClone(current);
      mergeIntoDraft(merged, providerPatch);
      return merged;
    });
    pending.push(promise);
    tasks.push({
      name: providerName,
      promise,
      rollback: async () => {
        if (!prev) return;
        await setter((current) => {
          const restored: Record<string, any> = cloneState(prev);
          for (const key of Object.keys(current)) {
            if (typeof current[key] !== 'function' && !(key in restored)) restored[key] = undefined;
          }
          return restored;
        });
      },
    });
  }
  return {
    patched: [],
    pending,
    tasks,
    rollbackSync: () => [],
  };
}

/** @internal — exposed only for unit tests */
export const _testOnlyRegistry = {
  register(entry: RegisteredStore): void {
    if (!entry?.name) return;
    _registry.set(entry.name, entry);
  },
  get(name: string): RegisteredStore | undefined {
    return _registry.get(name);
  },
  size(): number {
    return _registry.size;
  },
};

// ---------------------------------------------------------------------------
// Store factory helpers
// ---------------------------------------------------------------------------

function cloneState<S>(value: S): S {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as S;
}

function normalizeSessionKey(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `os_${cleaned || 'store'}`;
  return prefixed.slice(0, 64);
}

/**
 * In headless Node unit tests with no mocked DeviceClient and no HTTP server,
 * `fetch('/__device/...')` throws a relative-URL TypeError. Keep fire-and-forget
 * saves quiet there while still logging real browser/server failures.
 */
function isHeadlessNoServerError(err: unknown): boolean {
  return typeof window === 'undefined' && err instanceof TypeError;
}

function registerStore<S extends WritableState>(
  name: string,
  store: BoundStore<S>,
  reset: () => void,
) {
  _registry.set(name, {
    name,
    getState: store.getState,
    reset,
  });
}

// ---------------------------------------------------------------------------
// Public factory functions
// ---------------------------------------------------------------------------

/**
 * Create a persistent OS-layer Zustand store backed by a DeviceServer
 * `stateOnly` session slot (`os_state`, `os_clipboard`, `os_launcher`, etc.).
 *
 * Page-authority model:
 * - Reads and writes apply synchronously in memory for zero-latency React boot
 *   and frame-rate OS hooks.
 * - Writes coalesce into async `putState` calls against the active DeviceServer
 *   session, flushed by `__SIM__.waitForStateCommit()`.
 * - Hydrates once per session generation when `ensureOsStoresSynced()` (or
 *   `store.ensureSynced()`) runs; writes made before hydration finishes are
 *   preserved and replayed on top of adopted session state.
 * - Resets cleanly in memory on `resetAllOsStores()` without writing back to
 *   the old or new session.
 */
export function createOsStore<S extends WritableState>(
  name: string,
  defaultState: S,
  options?: CreateOsStoreOptions<S>,
): OsBoundStore<S> {
  const useImmer = options?.useImmer ?? true;
  const registerService = options?.registerToServiceRegistry ?? true;
  const sessionKey = normalizeSessionKey(options?.persistName ?? name);
  const getDefaultState = () => (options?.resetState ? options.resetState() : cloneState(defaultState));
  const initializer = () => getDefaultState();

  const baseStore = (
    useImmer
      ? create<S>()(subscribeWithSelector(immer(initializer as any)))
      : create<S>()(subscribeWithSelector(initializer))
  ) as BoundStore<S>;

  /** Mutates local Zustand state only (never schedules a session save). */
  const rawSet = baseStore.setState;

  let synced: { sid: string; gen: number; promise: Promise<void> } | null = null;
  let completedSyncGen = -1;
  let lastGen = DeviceClient.generation();
  let dirty = false;
  let saveQueued = false;
  let writeEpoch = 0;
  let unsavedWrites: Array<{ partial: unknown; replace: boolean }> = [];

  const busy = <T,>(work: Promise<T>): Promise<T> => {
    DeviceClient.hold(work);
    return work;
  };

  const syncGenState = () => {
    const gen = DeviceClient.generation();
    if (gen !== lastGen) {
      lastGen = gen;
      synced = null;
      completedSyncGen = -1;
      saveQueued = false;
      dirty = false;
      unsavedWrites = [];
    }
    return gen;
  };

  const syncNow = (gen: number) => {
    const readOrSeed =
      !dirty && unsavedWrites.length === 0 && typeof DeviceClient.getStateReadOnly === 'function'
        ? DeviceClient.getStateReadOnly<S>(sessionKey, gen).then((current) => {
            if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
            if (current.initialized && current.state && typeof current.state === 'object') {
              return { adopted: true as const, state: current.state, seededWrites: 0, seededEpoch: writeEpoch };
            }
            return { adopted: false as const, seeded: false as const, seededWrites: 0, seededEpoch: writeEpoch };
          })
        : DeviceClient.exclusive(async (api) => {
            const current = await api.getState<S>(sessionKey);
            if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
            if (current.initialized && current.state && typeof current.state === 'object') {
              return { adopted: true as const, state: current.state, seededWrites: 0, seededEpoch: writeEpoch };
            }
            // Uninitialized session: only seed if local writes have occurred; untouched
            // stores stay at defaults without wasting a PUT on every fresh boot.
            if (!dirty && unsavedWrites.length === 0) {
              return { adopted: false as const, seeded: false as const, seededWrites: 0, seededEpoch: writeEpoch };
            }
            const snapshot = cloneState(stripStateFunctions(baseStore.getState()));
            const seededWrites = unsavedWrites.length;
            const seededEpoch = writeEpoch;
            await api.putState(sessionKey, snapshot);
            if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
            return { adopted: false as const, seeded: true as const, seededWrites, seededEpoch };
          }, gen);
    return readOrSeed.then((outcome) => {
      if (DeviceClient.generation() !== gen) return;
      completedSyncGen = gen;
      if (outcome.adopted) {
        const defaults = getDefaultState();
        const validated = options?.validate
          ? options.validate(outcome.state, defaults)
          : ({ ...defaults, ...(outcome.state as Record<string, any>) } as S);
        rawSet(validated, true);
        if (unsavedWrites.length > 0) {
          const writes = unsavedWrites;
          unsavedWrites = [];
          for (const write of writes) {
            rawSet(write.partial as any, write.replace as any);
          }
          dirty = true;
          scheduleSave();
        } else {
          dirty = false;
        }
      } else if (outcome.seeded) {
        unsavedWrites = unsavedWrites.slice(outcome.seededWrites);
        if (writeEpoch === outcome.seededEpoch) {
          dirty = false;
        } else {
          dirty = true;
          scheduleSave();
        }
      }
    });
  };

  async function ensureSynced(force = false): Promise<void> {
    const gen = syncGenState();
    const sid = await DeviceClient.sessionId();
    if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
    if (force || !synced || synced.sid !== sid || synced.gen !== gen) {
      const promise = busy(syncNow(gen));
      synced = { sid, gen, promise };
      promise.catch(() => {
        if (synced?.promise === promise) synced = null;
      });
    }
    return synced.promise;
  }

  function scheduleSave(): void {
    const gen = syncGenState();
    if (saveQueued) return;
    saveQueued = true;
    const save = (async () => {
      await ensureSynced();
      if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
      if (!dirty) {
        saveQueued = false;
        return;
      }
      await DeviceClient.exclusive(async (api) => {
        if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
        saveQueued = false;
        if (!dirty) return;
        const epoch = writeEpoch;
        const snapshot = cloneState(stripStateFunctions(baseStore.getState()));
        await api.putState(sessionKey, snapshot);
        if (DeviceClient.generation() !== gen) throw new DeviceStaleError();
        if (writeEpoch === epoch) {
          dirty = false;
          unsavedWrites = [];
        } else {
          scheduleSave();
        }
      }, gen);
    })();
    busy(save).catch((err) => {
      if (gen === DeviceClient.generation()) saveQueued = false;
      if (err instanceof DeviceStaleError || isHeadlessNoServerError(err)) return;
      console.error(`[os-store] ${sessionKey}: could not save state`, err);
    });
  }

  const syncedSet = ((partial: unknown, replace?: boolean) => {
    const gen = syncGenState();
    const before = baseStore.getState();
    rawSet(partial as any, replace as any);
    const after = baseStore.getState();
    if (Object.is(before, after)) return;
    dirty = true;
    writeEpoch += 1;
    if (completedSyncGen !== gen) {
      unsavedWrites.push({ partial, replace: Boolean(replace) });
    }
    scheduleSave();
  }) as StoreApi<S>['setState'];

  baseStore.setState = syncedSet;

  const resetLocal = () => {
    lastGen = DeviceClient.generation();
    synced = null;
    completedSyncGen = -1;
    saveQueued = false;
    dirty = false;
    unsavedWrites = [];
    rawSet(getDefaultState(), true);
    options?.onReset?.();
  };

  _deviceOsStores.set(sessionKey, {
    sessionKey,
    ensureSynced,
    retrySave: scheduleSave,
    isDirty: () => {
      syncGenState();
      return dirty;
    },
    resetLocal,
  });

  if (registerService) {
    registerStore(name, baseStore, resetLocal);
  }

  return Object.assign(baseStore, { ensureSynced, resetLocal });
}

export function createVolatileOsStore<S extends WritableState>(
  name: string,
  defaultState: S,
  options?: Pick<CreateOsStoreOptions<S>, 'registerToServiceRegistry' | 'useImmer'>,
): BoundStore<S> {
  const useImmer = options?.useImmer ?? true;
  const register = options?.registerToServiceRegistry ?? true;
  const getDefaultState = () => cloneState(defaultState);
  const initializer = () => getDefaultState();

  const store = (
    useImmer
      ? create<S>()(subscribeWithSelector(immer(initializer as any)))
      : create<S>()(subscribeWithSelector(initializer))
  ) as BoundStore<S>;

  if (register) {
    registerStore(name, store, () => store.setState(getDefaultState(), true));
  }

  return store;
}
