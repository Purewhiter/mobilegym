import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

import { DeviceServer, type Session } from '../device/engine';
import { createEbayModule } from '../apps/Ebay/device';
import type { EbaySearchResult } from '../apps/Ebay/utils/search';
import { createRailway12306Module } from '../apps/Railway12306/device';
import { createRedBookModule } from '../apps/RedBook/device';
import { createXModule } from '../apps/X/device';

const registeredStoreOptions = new Map<string, { localKeys?: readonly string[]; syncSetState?: boolean }>();

let mockQueryResult: { data: unknown; loading: boolean; error: unknown; retry: () => void } = {
  data: undefined,
  loading: false,
  error: undefined,
  retry: vi.fn(),
};

vi.mock('../os/device/deviceStore', () => ({
  useDeviceQuery: () => mockQueryResult,
  prefetchDeviceQuery: async () => undefined,
  runDeviceQuery: async () => [],
  subscribeDeviceData: () => () => {},
  createDeviceAppStore: (
    appId: string,
    initialState: Record<string, unknown>,
    options: { localKeys?: readonly string[]; syncSetState?: boolean } | undefined,
    buildActions: (
      device: {
        command: (...args: unknown[]) => Promise<unknown>;
        optimistic: (...args: unknown[]) => Promise<unknown>;
      },
      set: (partial: unknown) => void,
      get: () => unknown,
    ) => Record<string, unknown>,
  ) => {
    registeredStoreOptions.set(appId, options ?? {});
    const store = create((set, get) => ({
      ...initialState,
      ...buildActions(
        {
          command: async () => undefined,
          optimistic: async () => undefined,
        },
        set,
        get,
      ),
    }));
    return Object.assign(store, { ensureSynced: async () => {} });
  },
}));

const { useEbayCategoriesQuery, useEbayProductQuery, useEbaySearch } = await import('../apps/Ebay/data/loader');
const {
  useRedBookFeed,
  useRedBookNote,
  useRedBookNotes,
  useRedBookSearchNotes,
  useRedBookSearchUsers,
  useRedBookUser,
  useRedBookUsers,
} = await import('../apps/RedBook/data/view');
const {
  useRedditFeed,
  useRedditPostByIdQuery,
  useRedditPostsByIdsQuery,
  useRedditSearchPostsQuery,
} = await import('../apps/Reddit/hooks/useRedditPosts');
const { useRedditCommentsQuery } = await import('../apps/Reddit/hooks/useRedditComments');
const {
  useXConnectionsQuery,
  useXHomeTimelines,
  useXHydratedPostsQuery,
  useXMatchUsersQuery,
  useXRepliesForPost,
  useXResolvedPostQuery,
  useXSearchPostsQuery,
  useXThreadPostsQuery,
  useXUserProfilePostsQuery,
  useXUserQuery,
  useXUserReplies,
  useXUsersQuery,
} = await import('../apps/X/data/view');
await import('../apps/TencentMeeting/state');

function runHook<T>(hook: () => T): T {
  let out!: T;
  const Probe: React.FC = () => {
    out = hook();
    return null;
  };
  renderToStaticMarkup(React.createElement(Probe));
  return out;
}

const server = new DeviceServer(process.cwd());
server.register(createEbayModule());
server.register(createRailway12306Module());
server.register(createRedBookModule({ cdnBase: '/cdn', appAssetsBase: '/@app-assets/' }));
server.register(createXModule({ cdnBase: '/cdn' }));

describe('eBay device module validation & unified search/viewProducts', () => {
  it('rejects malformed payloads and unknown keys with HTTP 400', () => {
    const badPayloads: unknown[] = [
      null,
      'invalid',
      [],
      { unexpectedKey: 1 },
      { user: 'not-an-object' },
      { recentSearches: {} },
      { savedItems: 'nope' },
      { cartItems: 123 },
      { homeProducts: {} },
      { messages: false },
      { settings: [] },
      { search: 'nope' },
      { search: { current: [] } },
      { search: { history: {} } },
      { search: { lastCompare: 'bad' } },
      { products: 42 },
      { products: ['not-an-object'] },
      { products: { '1': 'not-an-object-or-null' } },
    ];
    for (const payload of badPayloads) {
      expect(() => server.importState(server.createSession(), 'ebay', payload))
        .toThrowError(expect.objectContaining({ status: 400 }));
    }
  });

  it('supports numeric price bounds, limit=0 counts, continent filters, and per-session overlays', () => {
    const session = server.createSession();
    server.importState(session, 'ebay', {
      products: {
        '1': { title: 'Custom Sony Headphones DE', brand: 'Sony', price: 99, shipping: 0, location: '德国', buyingFormat: 'buyItNow' },
        '2': null,
      },
    });

    const countOnly = server.runQuery(session, 'ebay', 'search', {
      searchQuery: 'Sony',
      selectedLocation: '欧洲',
      priceRange: { min: 50, max: 150 },
      sortOption: 'priceLow',
      limit: 0,
    }) as EbaySearchResult;
    expect(countOnly.total).toBeGreaterThan(0);
    expect(countOnly.products).toEqual([]);

    const top1 = server.runQuery(session, 'ebay', 'search', {
      searchQuery: 'Custom Sony Headphones DE',
      selectedLocation: '欧洲',
      priceRange: { min: 90, max: 110 },
      sortOption: 'priceLow',
      limit: 1,
    }) as EbaySearchResult;
    expect(top1.total).toBe(1);
    expect(top1.products[0]).toMatchObject({ id: '1', title: 'Custom Sony Headphones DE', price: 99 });

    const allProducts = server.runQuery(session, 'ebay', 'viewProducts', {}) as Array<{ id: string }>;
    expect(allProducts.some((p) => p.id === '1')).toBe(true);
    expect(allProducts.some((p) => p.id === '2')).toBe(false);

    // Array replacement overlay
    const replaceSession = server.createSession();
    server.importState(replaceSession, 'ebay', {
      products: [
        { id: 'x1', title: 'Alpha Widget', brand: 'Acme', price: 25, shipping: 5, location: '英国', buyingFormat: 'buyItNow', condition: '全新', categoryId: 'electronics', typeId: 'fan', image: '' },
        { id: 'x2', title: 'Beta Widget', brand: 'Acme', price: 15, shipping: 0, location: '日本', buyingFormat: 'buyItNow', condition: '全新', categoryId: 'electronics', typeId: 'fan', image: '' },
      ],
    });
    const replaced = server.runQuery(replaceSession, 'ebay', 'search', {
      searchQuery: 'Widget',
      sortOption: 'priceLow',
      limit: 2,
    }) as EbaySearchResult;
    expect(replaced.products.map((p) => p.id)).toEqual(['x2', 'x1']);
  });
});

describe('Railway12306 device module validation & catalog/trip queries', () => {
  it('rejects unknown keys and invalid field shapes with HTTP 400', () => {
    const badPayloads: unknown[] = [
      null,
      [],
      { unknownField: true },
      { orders: {} },
      { passengers: 'bad' },
      { searchHistory: 123 },
      { notificationsRead: {} },
      { invoiceHeaders: false },
      { settings: [] },
      { userProfile: 'bad' },
      { auth: [] },
      { auth: { accounts: 'bad' } },
      { auth: { loginAttempts: {} } },
      { lastQuerySummary: [] },
      { loginUser: 'bad' },
      { invoiceEmail: 123 },
      { isLoggedIn: 'yes' },
      { seatInventory: [] },
      { clock: { today: 'bad-date', nowHHmm: '10:00' } },
    ];
    for (const payload of badPayloads) {
      expect(() => server.importState(server.createSession(), 'railway12306', payload))
        .toThrowError(expect.objectContaining({ status: 400 }));
    }
  });

  it('serves stations, routeCandidates, availableTrains, bookableTrips, isTripBookable, twoPassengerSeatInventory, and segmentSeatCount', () => {
    const today = '2026-03-15';
    const session = server.createSession();
    server.importState(session, 'railway12306', { clock: { today, nowHHmm: '08:00' }, orders: [] });

    const stations = server.runQuery(session, 'railway12306', 'stations', {}) as {
      stationCodeMap: Record<string, string>;
      cityStations: Record<string, string[]>;
    };
    expect(stations.stationCodeMap['SHH']).toBe('上海');
    expect(stations.cityStations['北京'].length).toBeGreaterThan(0);

    const candidates = server.runQuery(session, 'railway12306', 'routeCandidates', {
      from: '上海',
      to: '南京',
      onlyHighSpeed: true,
    }) as Array<{ trainCode: string; fromCode: string; toCode: string }>;
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((c) => c.trainCode.startsWith('G') || c.trainCode.startsWith('D') || c.trainCode.startsWith('C'))).toBe(true);

    const trips = server.runQuery(session, 'railway12306', 'bookableTrips', {
      today,
      routes: [['上海', '南京']],
      dateRangeDays: [1, 5],
      seatTypes: ['二等座'],
      schedulePrefs: ['earliest', 'fastest'],
      onlyHighSpeed: true,
      minDistinctTrains: 2,
    }) as Array<{ from_station: string; to_station: string; date: string; seat_type: string; schedule_pref: string }>;
    expect(trips.length).toBeGreaterThan(0);

    const sample = trips[0];
    expect(server.runQuery(session, 'railway12306', 'isTripBookable', {
      today,
      from: sample.from_station,
      to: sample.to_station,
      date: sample.date,
      schedulePref: sample.schedule_pref,
      seatType: sample.seat_type,
      onlyHighSpeed: true,
    })).toBe(true);

    const overlay = server.runQuery(session, 'railway12306', 'twoPassengerSeatInventory', {
      today,
      from: sample.from_station,
      to: sample.to_station,
      date: sample.date,
      schedulePref: sample.schedule_pref,
      seatType: sample.seat_type,
    }) as Record<string, number>;
    const firstLimitedEntry = Object.entries(overlay).find(([, count]) => count === 1);
    expect(firstLimitedEntry).toBeDefined();

    const [date, trainCode, fromCode, toCode, seatKey] = firstLimitedEntry![0].split('|');
    const constrained: Session = server.createSession();
    server.importState(constrained, 'railway12306', {
      clock: { today, nowHHmm: '08:00' },
      seatInventory: overlay,
      orders: [
        {
          id: 'ord_1',
          trainNo: trainCode,
          fromStation: fromCode,
          toStation: toCode,
          date,
          status: 'paid',
          tickets: [{ seatType: '二等座' }],
        },
      ],
    });
    expect(server.runQuery(constrained, 'railway12306', 'segmentSeatCount', {
      today,
      date,
      trainCode,
      from: fromCode,
      to: toCode,
      seatKey,
    })).toBe(0);

    const avail = server.runQuery(constrained, 'railway12306', 'availableTrains', {
      today,
      date,
      from: sample.from_station,
      to: sample.to_station,
      onlyHighSpeed: true,
    }) as Array<{ trainCode: string; generatedAvailability: Record<string, number> }>;
    const bookedTrain = avail.find((t) => t.trainCode === trainCode);
    expect(bookedTrain?.generatedAvailability[seatKey]).toBe(0);
  });
});

describe('RedBook & X device module hotSearch and importState validation', () => {
  it('exposes RedBook hotSearch & searchDefaults from catalog defaults and session overrides', () => {
    const defaults = JSON.parse(readFileSync(join(process.cwd(), 'apps', 'RedBook', 'data', 'defaults.json'), 'utf8')) as {
      hotSearch: Array<{ keyword: string }>;
      guessYouLike: string[];
    };
    const emptySession = server.createSession();
    server.importState(emptySession, 'redbook', {});
    expect(server.runQuery(emptySession, 'redbook', 'hotSearch', {})).toEqual(defaults.hotSearch);
    expect(server.runQuery(emptySession, 'redbook', 'searchDefaults', {})).toEqual({
      hotSearch: defaults.hotSearch,
      guessYouLike: defaults.guessYouLike,
    });

    const overrideSession = server.createSession();
    const customHot = [{ keyword: '春季露营', heat: '999万', isHot: true }];
    server.importState(overrideSession, 'redbook', { hotSearch: customHot, _temp: { activeCategory: 'recommend', citySubTab: 'recommend' } });
    expect(server.runQuery(overrideSession, 'redbook', 'hotSearch', {})).toEqual(customHot);
    expect(server.exportState(overrideSession, 'redbook')).not.toHaveProperty('_temp');
  });

  it('rejects invalid RedBook state shapes and unknown keys with HTTP 400', () => {
    const badPayloads: unknown[] = [
      null,
      [],
      { unknownKey: 1 },
      { user: [] },
      { notes: [] },
      { notes: { n1: 'bad' } },
      { comments: { c1: 42 } },
      { users: { u1: true } },
      { chats: {} },
      { notifications: 'bad' },
      { history: {} },
      { searchHistory: 1 },
      { hotSearch: {} },
      { guessYouLike: 'bad' },
      { settings: [] },
      { storage: 'bad' },
      { publishDraft: [] },
    ];
    for (const payload of badPayloads) {
      expect(() => server.importState(server.createSession(), 'redbook', payload))
        .toThrowError(expect.objectContaining({ status: 400 }));
    }
  });

  it('rejects invalid X state shapes/unknown keys with HTTP 400 while allowing defaults/page keys', () => {
    const badPayloads: unknown[] = [
      null,
      [],
      { unexpectedKey: true },
      { user: [] },
      { posts: [] },
      { posts: { p1: 'bad' } },
      { conversations: {} },
      { settings: [] },
    ];
    for (const payload of badPayloads) {
      expect(() => server.importState(server.createSession(), 'x', payload))
        .toThrowError(expect.objectContaining({ status: 400 }));
    }

    const session = server.createSession();
    server.importState(session, 'x', {
      trends: [],
      notifications: [],
      searchHistory: [],
      suggestedFollowingIds: [],
      currentSearchQuery: 'ai',
      pendingQuotedPostId: null,
      posts: { p1: null },
    });
    const exported = server.exportState(session, 'x') as Record<string, unknown>;
    expect(exported).toEqual({ posts: { p1: null } });
  });
});

describe('useDeviceQuery error/retry propagation across hooks & TencentMeeting localKeys', () => {
  beforeEach(() => {
    mockQueryResult = {
      data: undefined,
      loading: false,
      error: new Error('network down'),
      retry: vi.fn(),
    };
  });

  it('propagates error and retry from eBay, RedBook, Reddit, and X view hooks', () => {
    const err = mockQueryResult.error;
    const retry = mockQueryResult.retry;

    const ebaySearch = runHook(() => useEbaySearch({
      searchQuery: 'sony',
      buyingFormat: 'all',
      selectedCategoryId: null,
      selectedBrands: [],
      selectedLocation: null,
      freeShippingOnly: false,
      selectedConditions: [],
      priceRange: { min: '', max: '' },
      sortOption: 'bestMatch',
    }));
    expect(ebaySearch).toMatchObject({ ready: false, error: err, retry });
    expect(runHook(() => useEbayProductQuery('1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useEbayCategoriesQuery())).toMatchObject({ error: err, retry });

    expect(runHook(() => useRedBookFeed({ limit: 10 }))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookNotes(['n1']))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookNote('n1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookSearchNotes('food', 'comprehensive'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookUsers(['u1']))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookUser('u1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedBookSearchUsers('alice'))).toMatchObject({ error: err, retry });

    expect(runHook(() => useRedditFeed(20))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedditSearchPostsQuery('rust'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedditPostByIdQuery('p1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedditPostsByIdsQuery(['p1']))).toMatchObject({ error: err, retry });
    expect(runHook(() => useRedditCommentsQuery('p1'))).toMatchObject({ error: err, retry });

    expect(runHook(() => useXUsersQuery(['u1']))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXUserQuery('u1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXMatchUsersQuery('elon'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXConnectionsQuery('u1', 'following'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXHydratedPostsQuery())).toMatchObject({ error: err, retry });
    expect(runHook(() => useXHomeTimelines())).toMatchObject({ error: err, retry });
    expect(runHook(() => useXResolvedPostQuery('p1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXThreadPostsQuery('p1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXUserProfilePostsQuery('u1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXSearchPostsQuery('news'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXRepliesForPost('p1'))).toMatchObject({ error: err, retry });
    expect(runHook(() => useXUserReplies('u1'))).toMatchObject({ error: err, retry });
  });

  it('keeps TencentMeeting pendingMeetingConfig page-only while syncing activeMeeting/currentScheduledMeeting', () => {
    const opts = registeredStoreOptions.get('tencent_meeting');
    expect(opts).toEqual({ localKeys: ['pendingMeetingConfig'], syncSetState: true });
  });
});
