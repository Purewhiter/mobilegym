import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DeviceServer, type Session } from '../device/engine';
import { createWeatherModule, type ResolvedWeatherEntry } from '../apps/Weather/device';
import { createRailway12306Module } from '../apps/Railway12306/device';
import { createEbayModule } from '../apps/Ebay/device';
import type { EbaySearchResult } from '../apps/Ebay/utils/search';
import type { TrainInfo } from '../apps/Railway12306/types';

const server = new DeviceServer(process.cwd());
server.register(createWeatherModule());
server.register(createRailway12306Module());
server.register(createEbayModule());

describe('session catalog imports', () => {
  it.each(['weather', 'railway12306', 'ebay'])('rejects an unknown %s state field', app => {
    expect(() => server.importState(server.createSession(), app, { unexpected: true }))
      .toThrowError(expect.objectContaining({ status: 400 }));
  });

  it('aligns weather to local hours across midnight and merges only the importing session’s patch', () => {
    const clock = { nowMs: Date.parse('2026-11-19T23:19+08:00'), tzOffsetMinutes: 480 };
    const a = server.createSession();
    const b = server.createSession();
    const entries = (session: Session) => server.runQuery(session, 'weather', 'entries', {}) as Record<string, ResolvedWeatherEntry>;
    server.importState(a, 'weather', { clock, bundlesByCityId: { beijing: { bundle: { now: { temp: '-42' } } } } });
    server.importState(b, 'weather', { clock });
    const patched = entries(a).beijing.bundle;
    const original = entries(b).beijing.bundle;
    expect(patched.now).toEqual({ ...original.now, temp: '-42' });
    expect(original.now.temp).not.toBe('-42');
    expect(patched.daily).toEqual(original.daily);
    expect(patched.hourly).toEqual(original.hourly);
    expect(patched.now.obsTime).toBe('2026-11-19T23:19+08:00');
    // Compare every slot to the independent source hour, not just its relabelled timestamp.
    const raw = JSON.parse(readFileSync('apps/Weather/data/weatherBundles.json', 'utf8')) as Record<string, ResolvedWeatherEntry>;
    expect(patched.hourly).toHaveLength(24);
    for (const [i, slot] of patched.hourly.entries()) {
      const hour = String((23 + i) % 24).padStart(2, '0');
      const source = raw.beijing.bundle.hourly.find(item => item.fxTime.slice(11, 13) === hour)!;
      expect(slot).toEqual({ ...source, fxTime: `2026-11-${i === 0 ? '19' : '20'}T${hour}:00+08:00` });
    }
  });

  it('resolves a changed GPS position without reusing the old located forecast', () => {
    const session = server.createSession();
    server.importState(session, 'weather', { bundlesByCityId: {
      located: { lonLat: '116.3323982,39.9794688', bundle: { now: { temp: '-42' } } },
      shanghai: { bundle: { now: { temp: '31' } } },
    } });
    const entry = (lonLat: string) => server.runQuery(session, 'weather', 'entry', { lonLat });
    expect(entry('121.4737,31.2304')).toMatchObject({ bundle: { now: { temp: '31' } } });
    expect(entry('-74,40')).toBeNull();
  });

  it.each(['directTrains', 'transferPlans'])('uses the current search time for %s and keeps the clock for judge queries', query => {
    const session = server.createSession();
    const clock = { today: '2026-03-15', nowHHmm: '10:00' };
    server.importState(session, 'railway12306', { clock });
    const args = { from: '上海', to: '南京', date: clock.today };
    expect((server.runQuery(session, 'railway12306', query, args) as unknown[]).length).toBeGreaterThan(0);
    expect(server.runQuery(session, 'railway12306', query, {
      ...args, today: clock.today, nowHHmm: '23:59',
    })).toEqual([]);
    expect(server.runQuery(session, 'railway12306', query, {
      ...args, today: '2026-03-16', nowHHmm: '00:01',
    })).toEqual([]);
  });

  it('reserves exact railway capacity, releases cancelled seats, and keeps paid tickets reserved', () => {
    const a = server.createSession();
    const b = server.createSession();
    const date = '2026-03-20';
    const key = date + '|G7032|SHH|NJH|secondClass';
    const clock = { today: '2026-03-15', nowHHmm: '10:00' };
    const state = { clock, orders: [], searchForm: {}, queryState: {} };
    server.importState(b, 'railway12306', { ...state, seatInventory: {} });
    server.importState(a, 'railway12306', { ...state, seatInventory: { [key]: 1 } });
    const count = (session: Session) => {
      const trains = server.runQuery(session, 'railway12306', 'directTrains', { from: '上海', to: '南京', date }) as TrainInfo[];
      return trains.find(t => t.trainNo === 'G7032')!.seats.find(seat => seat.type === '二等')!.count;
    };
    const now = Date.parse('2026-03-15T10:00+08:00');
    const run = (name: string, ...args: unknown[]) => server.runCommand(a, 'railway12306', name, args, { now });
    const order = { id: 'test', trainNo: 'G7032', fromStation: '上海', toStation: '南京', date, status: 'pending' };
    const ticket = { seatType: '二等' };
    const baseline = count(b);
    expect(baseline).toBeGreaterThan(1);
    expect(count(a)).toBe(1);
    expect(() => run('addOrder', { ...order, tickets: [ticket, { seatType: '二等座' }] }))
      .toThrowError(expect.objectContaining({ status: 409 }));
    expect(count(a)).toBe(1);
    run('addOrder', { ...order, tickets: [ticket] });
    expect(count(a)).toBe(0);
    run('cancelPendingOrders');
    expect(count(a)).toBe(1);
    run('addOrder', { ...order, id: 'paid', tickets: [ticket] });
    for (const status of ['completed', 'paid']) {
      run('updateOrder', 'paid', { status });
      run('cancelPendingOrders');
      expect(count(a)).toBe(0);
    }
    expect(count(b)).toBe(baseline);
  });

  it('reuses a pending seat on replacement and keeps the old order when validation fails', () => {
    const session = server.createSession();
    const date = '2026-03-20';
    const key = `${date}|G7032|SHH|NJH|secondClass`;
    const ticket = { seatType: '二等' };
    const old = { id: 'old', trainNo: 'G7032', fromStation: '上海', toStation: '南京', date, status: 'pending', tickets: [ticket] };
    server.importState(session, 'railway12306', { seatInventory: { [key]: 1 }, orders: [old] });
    const now = Date.parse('2026-03-15T10:00+08:00');
    const state = () => server.exportState(session, 'railway12306');
    const replacement = { ...old, id: 'new' };

    expect(() => server.runCommand(session, 'railway12306', 'addOrder', [{ ...replacement, tickets: [ticket, ticket] }, true], { now }))
      .toThrowError(expect.objectContaining({ status: 409 }));
    expect(state()).toMatchObject({ orders: [old] });

    server.runCommand(session, 'railway12306', 'addOrder', [replacement, true], { now });
    expect(state()).toMatchObject({ orders: [replacement, { ...old, status: 'cancelled' }] });
  });

  it('rejects a booking at or after the catalog departure time without cancelling the previous order', () => {
    const session = server.createSession();
    const date = '2026-03-15';
    const order = { id: 'new', trainNo: 'G7042', fromStation: '上海', toStation: '南京', date,
      departTime: '23:59', status: 'pending', tickets: [{ seatType: '二等' }] };
    const old = { ...order, id: 'old', date: '2026-03-20' };
    server.importState(session, 'railway12306', {
      clock: { today: date, nowHHmm: '10:00' },
      orders: [old], seatInventory: { [date + '|G7042|SHH|NJH|secondClass']: -1 },
    });

    for (const timestamp of ['2026-03-15T10:13+08:00', '2026-03-15T23:59+08:00', '2026-03-16T00:01+08:00']) {
      expect(() => server.runCommand(session, 'railway12306', 'addOrder', [order, true], { now: Date.parse(timestamp) }))
        .toThrowError('train has already departed');
      expect(server.exportState(session, 'railway12306')).toMatchObject({ orders: [old] });
    }

    server.runCommand(session, 'railway12306', 'addOrder', [order, true], { now: Date.parse('2026-03-15T10:12+08:00') });
    expect(server.exportState(session, 'railway12306')).toMatchObject({ orders: [order, { ...old, status: 'cancelled' }] });
  });

  it('uses the order’s departure for a live-only route and the supplied local timezone', () => {
    const session = server.createSession();
    const order = { id: 'live', trainNo: 'G9999', fromStation: '未覆盖起点', toStation: '未覆盖终点',
      date: '2026-03-16', departTime: '00:30', status: 'pending', tickets: [{ seatType: '二等' }] };
    server.importState(session, 'railway12306', { orders: [] });

    expect(() => server.runCommand(session, 'railway12306', 'addOrder', [order, false, 330], { now: Date.parse('2026-03-16T00:30+05:30') }))
      .toThrowError('train has already departed');
    server.runCommand(session, 'railway12306', 'addOrder', [order, false, 330], { now: Date.parse('2026-03-16T00:29+05:30') });
    expect(server.exportState(session, 'railway12306')).toMatchObject({ orders: [order] });
  });

  it('reads the same Ebay product overlay in search, viewProducts, and detail', () => {
    const session = server.createSession();
    server.importState(session, 'ebay', { products: { '1': { title: 'Session fan', price: 17 }, '2': null } });
    const args = { searchQuery: 'Session fan', buyingFormat: 'all', selectedBrands: [], selectedConditions: [],
      selectedCategoryId: null, selectedLocation: null, priceRange: { min: '', max: '' }, sortOption: 'bestMatch' };
    const search = server.runQuery(session, 'ebay', 'search', args) as EbaySearchResult;
    const partialSearch = server.runQuery(session, 'ebay', 'search', { searchQuery: 'Session fan' }) as EbaySearchResult;
    const viewed = server.runQuery(session, 'ebay', 'viewProducts', {}) as Array<{ id: string; title: string; price: number }>;
    const product = server.runQuery(session, 'ebay', 'product', { id: '1' });
    expect(product).toMatchObject({ title: 'Session fan', price: 17, brand: 'Dyson' });
    expect(search.products).toEqual([product]);
    expect(partialSearch.products).toEqual([product]);
    expect(viewed.find(p => p.id === '1')).toEqual(product);
    expect(viewed.find(p => p.id === '2')).toBeUndefined();
    expect(server.runQuery(session, 'ebay', 'product', { id: '2' })).toBeNull();
  });
});
