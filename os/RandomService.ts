/**
 * RandomService — seeded randomness for the simulator (the `TimeService` of
 * random numbers). Apps must not call `Math.random()` (ESLint enforces it):
 * every random value a page shows or stores comes from here, so a run is
 * reproducible from its seed.
 *
 * Two ways to draw, both derived from the session seed:
 *
 *  - `stream(key)`: a generator for a stable business key, e.g.
 *    `railway.seat|<orderId>|<passenger>`. Same seed + same key = same numbers,
 *    whatever happened before. Prefer this whenever the value belongs to
 *    something with an identity (an order, a track, a list position).
 *
 *  - `nextStream(scope)`: a generator for the next item in a scope (new ids,
 *    verification codes, one-off draws). Item n of a scope is the same in every
 *    run with the same seed; the per-scope counters persist in the DeviceServer
 *    session (`os_random`) across reloads and reset cleanly with `__SIM__.reset()`.
 *
 * The seed is set per episode by the benchmark (`__SIM__.setRandomSeed`, see
 * bench_env MobileGymEnv.apply_random_seed). Without one it is `DEFAULT_SEED`,
 * so plain page loads are deterministic too.
 */

import { createOsStore } from './createOsStore';
import { DeviceClient } from './device/DeviceClient';

export type Rng = () => number;

export const DEFAULT_SEED = 0;

interface RandomState {
  seed: number;
  counters: Record<string, number>;
}

// Per-frame draws (animation particles) must never trigger session saves:
// these counters live in memory only and clear whenever the seed or DeviceClient
// generation changes.
let volatileSeed: number | null = null;
let volatileGen = -1;
const volatileCounters = new Map<string, number>();

const useRandomStore = createOsStore<RandomState>(
  'random',
  { seed: DEFAULT_SEED, counters: {} },
  {
    persistName: 'os_random',
    registerToServiceRegistry: false,
    useImmer: false,
    validate: (raw) => {
      const parsed = raw && typeof raw === 'object' ? (raw as Partial<RandomState>) : null;
      if (parsed && Number.isFinite(parsed.seed) && parsed.counters && typeof parsed.counters === 'object') {
        return {
          seed: Math.trunc(parsed.seed as number) >>> 0,
          counters: { ...parsed.counters },
        };
      }
      return { seed: DEFAULT_SEED, counters: {} };
    },
    onReset: () => {
      volatileSeed = null;
      volatileGen = -1;
      volatileCounters.clear();
    },
  },
);

// ── Hashing ────────────────────────────────────────────────────────

function fnv1a(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: small, fast, good enough for UI and test data. */
export function mulberry32(seed: number): Rng {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t ^= (t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Seed ───────────────────────────────────────────────────────────

export function getSeed(): number {
  return useRandomStore.getState().seed;
}

/** Set the session seed. Changing it restarts every scope's sequence. */
export function setSeed(seed: number): void {
  if (!Number.isFinite(seed)) throw new Error(`invalid random seed: ${seed}`);
  const current = useRandomStore.getState();
  const next = Math.trunc(seed) >>> 0;
  if (current.seed === next) return;
  useRandomStore.setState({ seed: next, counters: {} }, true);
}

/** Sync RandomService state with the active DeviceServer session. */
export function ensureRandomSynced(force = false): Promise<void> {
  return useRandomStore.ensureSynced(force);
}

// ── Draws ──────────────────────────────────────────────────────────

/** Generator for a stable business key (same seed + key = same sequence). */
export function stream(key: string): Rng {
  return mulberry32(fnv1a(`${useRandomStore.getState().seed}|${key}`));
}

/** Generator for the next item of `scope` (item n is the same in every run with the same seed). */
export function nextStream(scope: string): Rng {
  const current = useRandomStore.getState();
  const n = current.counters[scope] ?? 0;
  useRandomStore.setState(
    {
      seed: current.seed,
      counters: { ...current.counters, [scope]: n + 1 },
    },
    true,
  );
  return stream(`${scope}#${n}`);
}

/** One number in [0, 1) for the next item of `scope`. */
export function next(scope: string): number {
  return nextStream(scope)();
}

/**
 * Like `next(scope)` (item n of a scope gives the same number), but the counter
 * is kept in memory and restarts with each page load or episode reset. For
 * decorative draws whose values nobody stores, such as WMR `rand()` in animations.
 */
export function nextVolatile(scope: string): number {
  const seed = useRandomStore.getState().seed;
  const gen = DeviceClient.generation();
  if (volatileSeed !== seed || volatileGen !== gen) {
    volatileCounters.clear();
    volatileSeed = seed;
    volatileGen = gen;
  }
  const n = volatileCounters.get(scope) ?? 0;
  volatileCounters.set(scope, n + 1);
  return stream(`${scope}#${n}`)();
}

// ── Helpers on a generator ─────────────────────────────────────────

/** Integer in [min, maxExclusive). */
export function int(rng: Rng, min: number, maxExclusive: number): number {
  return min + Math.floor(rng() * (maxExclusive - min));
}

export function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/** `length` decimal digits (verification codes, card numbers). */
export function digits(rng: Rng, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += Math.floor(rng() * 10);
  return out;
}

/** `length` base-36 characters (id suffixes). */
export function base36(rng: Rng, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += Math.floor(rng() * 36).toString(36);
  return out;
}

/** Shuffled copy (Fisher–Yates). */
export function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Test hook: forget in-memory state (next `ensureRandomSynced()` re-hydrates from session). */
export function _resetForTests(): void {
  useRandomStore.resetLocal();
}
