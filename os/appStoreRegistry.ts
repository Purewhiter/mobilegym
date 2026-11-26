// os/appStoreRegistry.ts
import type { StoreApi } from 'zustand';

type AnyStore = StoreApi<any>;

// Registered app stores (device-backed Zustand mirrors).
const storeRegistry = new Map<string, AnyStore>();
const resetRegistry = new Map<string, () => void>();

// --- Reference-equality cache for getAllStoreStates() ---
// Zustand uses immutable updates: each setState produces a new reference.
// We cache the stripped (function-free) result keyed by the raw state reference,
// so unchanged stores skip adapter + Object.entries stripping on repeated reads.
const stateCache = new Map<string, { rawRef: any; state: Record<string, any> }>();

/**
 * Register a store (e.g. device-backed app store) so it participates in
 * `__SIM__.getState()` and `__SIM__.resetState()`.
 */
export function registerAppStore(appId: string, store: AnyStore, reset: () => void): void {
  storeRegistry.set(appId, store);
  resetRegistry.set(appId, reset);
  stateCache.delete(appId);
}

// --- External state setters (`__SIM__.setState` write routing) ---
/** Receives a function that applies the caller's patch to a given current state. */
export type StateSetter = (applyPatch: (current: Record<string, any>) => Record<string, any>) => Promise<void> | void;

const stateSetters = new Map<string, StateSetter>();

/**
 * Route `__SIM__.setState` writes for `appId` through `setter` instead of a raw
 * `store.setState`. Device-backed stores sync with the device session first and
 * push the merged snapshot back.
 */
export function registerStateSetter(appId: string, setter: StateSetter): void {
  stateSetters.set(appId, setter);
}

export function getStateSetter(appId: string): StateSetter | undefined {
  return stateSetters.get(appId);
}

/**
 * Reset every registered app store's in-memory mirror back to its initial state
 * (keeping actions intact).
 */
export function resetAllAppStores(): void {
  for (const [appId, reset] of resetRegistry) {
    try {
      reset();
    } catch (err) {
      console.error(`[AppStoreRegistry] reset failed: ${appId}`, err);
    }
  }
}

/**
 * Shallow comparison for memoSelector inputs.
 * Fast path: Object.is for primitives / same reference.
 * Slow path: if both are arrays or plain objects, compare elements/own keys with Object.is.
 */
function shallowInputEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b as object);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.is((a as any)[key], (b as any)[key])) return false;
  }
  return true;
}

/**
 * Create a memoized selector (reselect-style).
 * Prevents Zustand v5 / useSyncExternalStore infinite re-render loops when
 * deriving arrays/objects from store state.
 */
export function memoSelector<S, I, R>(
  inputFn: (state: S) => I,
  computeFn: (input: I) => R,
): (state: S) => R {
  let prevInput: I;
  let prevResult: R;
  let initialized = false;
  return (state: S) => {
    const input = inputFn(state);
    if (initialized && shallowInputEqual(input, prevInput)) return prevResult;
    initialized = true;
    prevInput = input;
    prevResult = computeFn(input);
    return prevResult;
  };
}

// --- State adapters (optional view projection for `getAllStoreStates`) ---
const stateAdapters = new Map<string, (raw: any) => any>();

/**
 * Register a state adapter applied when `getAllStoreStates()` projects a store's
 * internal state into its external snapshot shape.
 */
export function registerStateAdapter(appId: string, adapter: (raw: any) => any): void {
  stateAdapters.set(appId, adapter);
  stateCache.delete(appId);
}

/**
 * Invalidate the `getAllStoreStates()` cache for a specific app.
 * Call when an adapter depends on external state that changed independently of
 * the app's own store.
 */
export function invalidateStateCache(appId: string): void {
  stateCache.delete(appId);
}

// --- OS-layer read API ---

export function getStore(appId: string): AnyStore | undefined {
  return storeRegistry.get(appId);
}

export function getAllStoreStates(): Record<string, any> {
  const states: Record<string, any> = {};
  for (const [appId, store] of storeRegistry) {
    try {
      const raw = store.getState();
      const cached = stateCache.get(appId);
      if (cached && cached.rawRef === raw) {
        states[appId] = cached.state;
        continue;
      }

      let adapted = raw;
      const adapter = stateAdapters.get(appId);
      if (adapter) adapted = adapter(raw);
      const state: Record<string, any> = {};
      for (const [k, v] of Object.entries(adapted)) {
        if (typeof v !== 'function') state[k] = v;
      }
      stateCache.set(appId, { rawRef: raw, state });
      states[appId] = state;
    } catch {
      states[appId] = { error: 'Failed to get state' };
    }
  }
  return states;
}

// Dev-only: expose the live store registry so bench tests can dispatch real
// app actions via Playwright (e.g. window.__BENCH_STORES__.get('reddit').
// getState().deleteOwnComment(id)). The Map is bound once but stays live as
// new apps register, since later registrations mutate the same Map instance.
if (import.meta.env?.DEV && typeof window !== 'undefined') {
  (window as any).__BENCH_STORES__ = storeRegistry;
}
