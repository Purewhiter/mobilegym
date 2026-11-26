/**
 * Ebay on the device server.
 *
 * The catalog (`products.json` ~6MB, `categories.json`) is loaded once per
 * server process and shared by every session, with optional per-session
 * `products` overrides (`Record<id, ProductItem | null>` or `ProductItem[]`)
 * layered on top. Image URLs depend on the page's CDN base, so the page
 * resolves them (`data/loader.ts`).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog } from '../../../device/engine';
import type { EbaySearchSnapshot } from '../state';
import type { ProductItem } from '../types';
import { searchEbayProducts, type EbaySearchParams } from '../utils/search';

export type EbayDeviceState = Record<string, any> & {
  recentSearches: { id: string; query: string }[];
  settings: { themeId: string };
  search: {
    current: Omit<EbaySearchSnapshot, 'id'>;
    history: EbaySearchSnapshot[];
    lastCompare: { a: EbaySearchSnapshot; b: EbaySearchSnapshot; cheaper: 'A' | 'B' | 'same' } | null;
  };
  products?: Record<string, Partial<ProductItem> | null> | ProductItem[];
};

const ALLOWED_EBAY_KEYS = new Set<string>([
  'user',
  'recentSearches',
  'savedItems',
  'cartItems',
  'homeProducts',
  'messages',
  'settings',
  'search',
  'products',
]);

// ── Catalog ─────────────────────────────────────────────────────────

interface EbayCatalogExtras {
  products: ProductItem[];
  productById: Map<string, ProductItem>;
  categories: unknown[];
}

function loadCatalog(root: string): Catalog {
  const dataDir = join(root, 'apps', 'Ebay', 'data');
  const read = <T,>(name: string) => JSON.parse(readFileSync(join(dataDir, name), 'utf8')) as T;
  const products = read<ProductItem[]>('products.json');
  const extras: EbayCatalogExtras = {
    products,
    productById: new Map(products.map((p) => [String(p.id), p])),
    categories: read('categories.json'),
  };
  return { collections: new Map(), extras: extras as unknown as Record<string, unknown> };
}

const extras = (ctx: { catalog: Catalog }) => ctx.catalog.extras as unknown as EbayCatalogExtras;

function overlaidProduct(
  id: string, base: ProductItem | undefined, patch: Partial<ProductItem> | null | undefined,
): ProductItem | null {
  if (patch === undefined) return base ?? null;
  if (patch === null) return null;
  return { ...base, ...patch, id } as ProductItem;
}

function resolveEffectiveProducts(ctx: AppContext<EbayDeviceState>): ProductItem[] {
  const catalog = extras(ctx);
  const overrides = ctx.state.products;
  if (!overrides) return catalog.products;
  if (Array.isArray(overrides)) return overrides;

  const products = catalog.products.map(base => overlaidProduct(base.id, base, overrides[base.id]));
  for (const [id, patch] of Object.entries(overrides)) {
    if (!catalog.productById.has(id)) products.push(overlaidProduct(id, undefined, patch));
  }
  return products.filter(product => product !== null);
}

function resolveSingleProduct(ctx: AppContext<EbayDeviceState>, id: string): ProductItem | null {
  const overrides = ctx.state.products;
  if (Array.isArray(overrides)) return overrides.find(product => String(product.id) === id) ?? null;
  return overlaidProduct(id, extras(ctx).productById.get(id), overrides?.[id]);
}

// ── Commands (one per store action) ─────────────────────────────────

const commands: AppModule<EbayDeviceState>['commands'] = {
  addRecentSearch(ctx, [query]) {
    const q = String(query ?? '').trim();
    if (!q) return;
    const recent = ctx.state.recentSearches ?? [];
    ctx.state = {
      ...ctx.state,
      recentSearches: [{ id: `${recent.length + 1}`, query: q }, ...recent.filter((item) => item.query !== q)],
    };
  },

  clearRecentSearches(ctx) {
    ctx.state = { ...ctx.state, recentSearches: [] };
  },

  updateSettings(ctx, [patch]) {
    ctx.state = { ...ctx.state, settings: { ...ctx.state.settings, ...(patch as object) } };
  },

  setSearchCurrent(ctx, [patch]) {
    const search = ctx.state.search;
    ctx.state = { ...ctx.state, search: { ...search, current: { ...search.current, ...(patch as object) } } };
  },

  recordSearchSnapshot(ctx) {
    const search = ctx.state.search;
    const history = [...search.history, { id: `${search.history.length + 1}`, ...search.current }];
    let lastCompare = search.lastCompare;
    if (history.length >= 2) {
      const a = history[history.length - 2];
      const b = history[history.length - 1];
      const at = a.firstTotalCents;
      const bt = b.firstTotalCents;
      const cheaper: 'A' | 'B' | 'same' =
        at == null || bt == null ? 'same' : at < bt ? 'A' : bt < at ? 'B' : 'same';
      lastCompare = { a, b, cheaper };
    }
    ctx.state = { ...ctx.state, search: { ...search, history, lastCompare } };
  },
};

// ── Queries ─────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateEbayState(raw: unknown): EbayDeviceState {
  if (!isPlainObject(raw)) {
    throw new DeviceError(400, 'ebay state must be an object');
  }
  const unknown = Object.keys(raw).filter((k) => !ALLOWED_EBAY_KEYS.has(k));
  if (unknown.length > 0) {
    throw new DeviceError(400, `ebay state has unsupported key(s): ${unknown.join(', ')}`);
  }

  if (raw.user !== undefined && raw.user !== null && !isPlainObject(raw.user)) {
    throw new DeviceError(400, 'ebay user must be an object or null');
  }
  for (const arrayKey of ['recentSearches', 'savedItems', 'cartItems', 'homeProducts', 'messages'] as const) {
    if (raw[arrayKey] !== undefined && !Array.isArray(raw[arrayKey])) {
      throw new DeviceError(400, `ebay ${arrayKey} must be an array`);
    }
  }
  if (raw.settings !== undefined && !isPlainObject(raw.settings)) {
    throw new DeviceError(400, 'ebay settings must be an object');
  }
  if (raw.search !== undefined) {
    if (!isPlainObject(raw.search)) {
      throw new DeviceError(400, 'ebay search must be an object');
    }
    if (raw.search.current !== undefined && !isPlainObject(raw.search.current)) {
      throw new DeviceError(400, 'ebay search.current must be an object');
    }
    if (raw.search.history !== undefined && !Array.isArray(raw.search.history)) {
      throw new DeviceError(400, 'ebay search.history must be an array');
    }
    if (raw.search.lastCompare !== undefined && raw.search.lastCompare !== null && !isPlainObject(raw.search.lastCompare)) {
      throw new DeviceError(400, 'ebay search.lastCompare must be an object or null');
    }
  }
  if (raw.products !== undefined) {
    if (Array.isArray(raw.products)) {
      for (const item of raw.products) {
        if (!isPlainObject(item)) {
          throw new DeviceError(400, 'ebay products array items must be objects');
        }
      }
    } else if (isPlainObject(raw.products)) {
      for (const [id, patch] of Object.entries(raw.products)) {
        if (patch !== null && !isPlainObject(patch)) {
          throw new DeviceError(400, `ebay products[${id}] must be an object or null`);
        }
      }
    } else {
      throw new DeviceError(400, 'ebay products must be an array or object');
    }
  }

  return raw as EbayDeviceState;
}

function normalizePriceBound(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeSearchParams(args: Record<string, unknown>): EbaySearchParams {
  const priceRange = isPlainObject(args.priceRange)
    ? args.priceRange as { min?: unknown; max?: unknown }
    : {};
  const buyingFormat = (typeof args.buyingFormat === 'string' && args.buyingFormat)
    ? args.buyingFormat as EbaySearchParams['buyingFormat']
    : 'all';
  const sortOption = (typeof args.sortOption === 'string' && args.sortOption)
    ? args.sortOption as EbaySearchParams['sortOption']
    : 'bestMatch';
  return {
    searchQuery: typeof args.searchQuery === 'string'
      ? args.searchQuery
      : (typeof args.query === 'string' ? args.query : ''),
    buyingFormat,
    selectedCategoryId: typeof args.selectedCategoryId === 'string' && args.selectedCategoryId
      ? args.selectedCategoryId
      : null,
    selectedBrands: Array.isArray(args.selectedBrands) ? args.selectedBrands.map(String) : [],
    selectedLocation: typeof args.selectedLocation === 'string' && args.selectedLocation
      ? args.selectedLocation
      : null,
    freeShippingOnly: Boolean(args.freeShippingOnly),
    selectedConditions: Array.isArray(args.selectedConditions) ? args.selectedConditions.map(String) : [],
    priceRange: {
      min: normalizePriceBound(priceRange.min),
      max: normalizePriceBound(priceRange.max),
    },
    sortOption,
    ...(args.limit !== undefined && args.limit !== null ? { limit: Number(args.limit) } : {}),
  };
}

const queries: AppModule<EbayDeviceState>['queries'] = {
  /** Search results and filter-drawer counts (layered with per-session `products` overrides). */
  search: (ctx, args) => searchEbayProducts(resolveEffectiveProducts(ctx), normalizeSearchParams(args)),
  /** Effective catalog merged with per-session `products` overrides (used by judges/samplers via DeviceView). */
  viewProducts: (ctx) => resolveEffectiveProducts(ctx),
  product: (ctx, args) => resolveSingleProduct(ctx, String(args.id ?? '')),
  categories: (ctx) => extras(ctx).categories,
};

export function createEbayModule(): AppModule<EbayDeviceState> {
  return {
    appId: 'ebay',
    loadCatalog,
    materialize() {},
    exportState: ctx => ctx.state,
    importState: validateEbayState,
    commands,
    queries,
  };
}
