/**
 * Railway12306 on the device server.
 *
 * The offline train catalog (data/catalog/trainCatalog.json, ~24MB) is loaded
 * and indexed once per server process instead of once per page that searches
 * for trains. Session-level `seatInventory` overrides and active order seat
 * deductions are resolved here so `directTrains`, `transferPlans`, `addOrder`,
 * and Python `DeviceView` judges share one authoritative inventory view.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog } from '../../../device/engine';
import { localMinute } from '../../../device/clock';
import defaults from '../data/defaults.json';
import {
  createTrainCatalog,
  hasDeparturePassed,
  type CatalogClock,
  type CatalogJson,
  type SeatCountResolver,
  type TrainCatalog,
} from '../services/catalogService';
import type { InvoiceHeader, OrderRecord, Passenger, RailwaySettings } from '../types';

export type AuthAccount = { username: string; password: string; name?: string; idNo?: string; phone?: string; email?: string };
type AuthAttempt = { username: string; password: string; ok: boolean; at: number; reason?: string };
type ResetVerification = {
  phone: string;
  code: string;
  issuedAt: number;
  expiresInSec: number;
  used: boolean;
};

export interface AuthState {
  accounts: AuthAccount[];
  loginAttempts: AuthAttempt[];
  lastLoginHint?: string;
  resetVerification?: ResetVerification | null;
  resetVerificationAttempts?: Array<{ phone: string; code: string; ok: boolean; reason?: string; at: number }>;
}

export type RailwayUserProfile = typeof defaults.user;

export interface RailwayDeviceState {
  searchHistory: string[];
  orders: OrderRecord[];
  passengers: Passenger[];
  settings: RailwaySettings;
  notificationsRead: string[];
  lastQuerySummary: { from: string; to: string; date: string; count: number } | null;
  invoiceHeaders: InvoiceHeader[];
  invoiceEmail: string;
  userProfile: RailwayUserProfile;
  isLoggedIn: boolean;
  loginUser: { username: string; password?: string; phone?: string; email?: string } | null;
  auth: AuthState;
  /**
   * Session-scoped base seat count overrides keyed by
   * `${date}|${trainCode}|${fromCode}|${toCode}|${seatKey}` (-1 = abundant, >=0 = exact).
   */
  seatInventory?: Record<string, number>;
  /** Session boot clock in the device's local calendar, for `DeviceView` queries. */
  clock?: CatalogClock;
}

export const RAILWAY_STATE_KEYS = [
  'searchHistory', 'orders', 'passengers', 'settings', 'notificationsRead', 'lastQuerySummary',
  'invoiceHeaders', 'invoiceEmail', 'userProfile', 'isLoggedIn', 'loginUser', 'auth',
  'seatInventory', 'clock',
] as const satisfies readonly (keyof RailwayDeviceState)[];

const IGNORED_ADAPTER_AND_PAGE_KEYS = new Set<string>([
  'from', 'to', 'date', 'isStudent', 'stationSelectTarget', 'selectedTrain',
  'directTrains', 'transferPlans', '_temp',
  'searchForm', 'user', 'notifications', 'account', 'studentVerify', 'servicePhones',
  'queryState', 'lastPickedTrain', 'lastLoginHint', 'stationBoardDepartures', 'stationBoardArrivals',
]);

const ALLOWED_IMPORT_KEYS = new Set<string>([...RAILWAY_STATE_KEYS, ...IGNORED_ADAPTER_AND_PAGE_KEYS]);

type Ctx = AppContext<RailwayDeviceState>;
export type AuthResult = { ok: boolean; reason?: string };

const trainCatalog = (catalog: Catalog) => catalog.extras.trains as TrainCatalog;

function resolveClock(ctx: Ctx, args: Record<string, unknown>): CatalogClock {
  const today = String(args.today ?? ctx.state.clock?.today ?? '');
  const nowHHmm = String(args.nowHHmm ?? ctx.state.clock?.nowHHmm ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(today) && /^\d{2}:\d{2}$/.test(nowHHmm)) {
    return { today, nowHHmm };
  }
  throw new DeviceError(400, 'railway12306 catalog queries need today (YYYY-MM-DD) and nowHHmm (HH:mm)');
}

function computeActiveBookedSeats(orders: OrderRecord[], catalog: TrainCatalog): Map<string, number> {
  const booked = new Map<string, number>();
  for (const order of orders) {
    if (order.status === 'cancelled') continue; // Pending and paid (completed in the UI) hold their seats.
    for (const ticket of order.tickets ?? []) {
      const rawKey = `${order.date}|${order.trainNo}|${order.fromStation}|${order.toStation}|${ticket.seatType}`;
      const normKey = catalog.normalizeInventoryKey(rawKey);
      if (!normKey) continue;
      booked.set(normKey, (booked.get(normKey) ?? 0) + 1);
    }
  }
  return booked;
}

function makeSeatCountResolver(ctx: Ctx, orders = ctx.state.orders ?? []): SeatCountResolver {
  const catalog = trainCatalog(ctx.catalog);
  const booked = computeActiveBookedSeats(orders, catalog);
  const overrides = ctx.state.seatInventory;
  return ({ trainCode, fromCode, toCode, date, seatKey, generatedCount }) => {
    const key = `${date}|${trainCode}|${fromCode}|${toCode}|${seatKey}`;
    const base = overrides && Object.prototype.hasOwnProperty.call(overrides, key)
      ? overrides[key]
      : generatedCount;
    if (base === -1) return -1;
    const held = booked.get(key) ?? 0;
    return Math.max(0, base - held);
  };
}

function validateOrderCapacity(ctx: Ctx, order: OrderRecord, orders: OrderRecord[], clock: CatalogClock): void {
  const tickets = order.tickets ?? [];
  if (tickets.length === 0) return;

  const catalog = trainCatalog(ctx.catalog);
  const resolver = makeSeatCountResolver(ctx, orders);

  const requestedBySeat = new Map<string, number>();
  for (const ticket of tickets) {
    const rawKey = `${order.date}|${order.trainNo}|${order.fromStation}|${order.toStation}|${ticket.seatType}`;
    const key = catalog.normalizeInventoryKey(rawKey);
    if (!key) throw new DeviceError(400, `invalid order segment: ${rawKey}`);
    requestedBySeat.set(key, (requestedBySeat.get(key) ?? 0) + 1);
  }

  for (const [key, requested] of requestedBySeat) {
    const [date, trainCode, fromCode, toCode, seatKey] = key.split('|');
    const segment = catalog.resolveSegmentSeat(trainCode, fromCode, toCode, seatKey, date, clock);
    // Uncovered routes use the live API. Enforce injected inventory there too.
    if (!segment && ctx.state.seatInventory?.[key] === undefined) continue;
    const available = resolver({ trainCode, fromCode, toCode, date, seatKey, generatedCount: segment?.generatedCount ?? 0 });
    if (available !== -1 && requested > available) {
      throw new DeviceError(409, `insufficient seats for ${key}: requested ${requested}, available ${available}`);
    }
  }
}

function cancelPending(orders: OrderRecord[] = []): OrderRecord[] {
  return orders.map(order => order.status === 'pending' ? { ...order, status: 'cancelled' } : order);
}

function maskName(raw: string): string {
  const compact = String(raw ?? '').trim().replace(/\s+/g, '');
  if (!compact) return '';
  return `${compact.slice(0, 1)}**`;
}

function maskPhone(raw: string): string {
  const digits = String(raw ?? '').replace(/\D+/g, '');
  if (digits.length < 7) return digits;
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

/**
 * Profile of a freshly signed-in account. `pointsExpireDate` is formatted by
 * the page, which owns the simulated calendar and time zone.
 */
function buildUserProfile(name: string, phone: string, pointsExpireDate: string): RailwayUserProfile {
  return {
    ...defaults.user,
    name: maskName(name),
    phone: maskPhone(phone),
    phoneVerified: true,
    realNameVerified: true,
    memberLevel: '一星会员',
    points: 0,
    diningPoints: 0,
    pointsExpireDate,
    upgradeNeeded: 500,
  };
}

const str = (value: unknown) => String(value ?? '').trim();

function patchAuth(ctx: Ctx, patch: Partial<AuthState>): void {
  ctx.state = { ...ctx.state, auth: { ...ctx.state.auth, ...patch } };
}

function patchOrder(ctx: Ctx, id: string, patch: Partial<OrderRecord>): void {
  ctx.state = { ...ctx.state, orders: ctx.state.orders.map(o => (o.id === id ? { ...o, ...patch } : o)) };
}

// ── Commands (one per store action) ─────────────────────────────────

const commands: AppModule<RailwayDeviceState>['commands'] = {
  recordQuery(ctx, [from, to, date, count]) {
    const entry = `${from}--${to}`;
    const history = ctx.state.searchHistory.filter(h => h !== entry);
    ctx.state = {
      ...ctx.state,
      searchHistory: [entry, ...history].slice(0, 5),
      lastQuerySummary: { from: String(from), to: String(to), date: String(date), count: Number(count) },
    };
  },

  addOrder(ctx, [order, replacePending, offsetMinutes = 480], { now }) {
    const nextOrder = order as OrderRecord;
    if (typeof offsetMinutes !== 'number' || !Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) {
      throw new DeviceError(400, 'invalid device timezone offset');
    }
    const localTime = localMinute(now, offsetMinutes);
    const clock = { today: localTime.slice(0, 10), nowHHmm: localTime.slice(11) };
    const departure = trainCatalog(ctx.catalog).departureTime(nextOrder.trainNo, nextOrder.fromStation, nextOrder.toStation)
      ?? nextOrder.departTime;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextOrder.date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(departure)) {
      throw new DeviceError(400, 'invalid order departure time');
    }
    if (hasDeparturePassed(nextOrder.date, departure, clock)) {
      throw new DeviceError(409, 'train has already departed');
    }
    const remainingOrders = replacePending ? cancelPending(ctx.state.orders) : ctx.state.orders ?? [];
    validateOrderCapacity(ctx, nextOrder, remainingOrders, clock);
    ctx.state = { ...ctx.state, orders: [nextOrder, ...remainingOrders] };
  },
  updateOrder(ctx, [id, patch]) {
    patchOrder(ctx, String(id), patch as Partial<OrderRecord>);
  },
  /** Cancel every pending order (a new booking replaces the unpaid one). */
  cancelPendingOrders(ctx) {
    ctx.state = {
      ...ctx.state,
      orders: cancelPending(ctx.state.orders),
    };
  },
  updatePassengers(ctx, [passengers]) {
    ctx.state = { ...ctx.state, passengers: passengers as Passenger[] };
  },
  updateSettings(ctx, [patch]) {
    ctx.state = { ...ctx.state, settings: { ...ctx.state.settings, ...(patch as Partial<RailwaySettings>) } };
  },
  toggleSetting(ctx, [key]) {
    const name = String(key) as keyof RailwaySettings;
    if (typeof ctx.state.settings[name] !== 'boolean') {
      throw new DeviceError(400, `railway12306 setting ${name} is not a switch`);
    }
    ctx.state = { ...ctx.state, settings: { ...ctx.state.settings, [name]: !ctx.state.settings[name] } };
  },
  markNotificationRead(ctx, [id]) {
    const key = String(id);
    if (ctx.state.notificationsRead.includes(key)) return;
    ctx.state = { ...ctx.state, notificationsRead: [...ctx.state.notificationsRead, key] };
  },
  addInvoiceHeader(ctx, [header], { now }) {
    const next = header as Omit<InvoiceHeader, 'id'>;
    const existing = next.isDefault
      ? ctx.state.invoiceHeaders.map(h => ({ ...h, isDefault: false }))
      : [...ctx.state.invoiceHeaders];
    const existingIds = new Set(ctx.state.invoiceHeaders.map(h => h.id));
    const baseId = `ih_${now}`;
    let id = baseId;
    for (let suffix = 2; existingIds.has(id); suffix += 1) {
      id = `${baseId}_${suffix}`;
    }
    ctx.state = { ...ctx.state, invoiceHeaders: [{ ...next, id }, ...existing] };
  },
  setInvoiceEmail(ctx, [email]) {
    ctx.state = { ...ctx.state, invoiceEmail: String(email ?? '') };
  },

  // ── Auth ──
  login(ctx, [username, password, pointsExpireDate], { now }): AuthResult {
    const uname = str(username);
    const pwd = str(password);
    if (!uname) return { ok: false, reason: 'missing_username' };
    if (!pwd) return { ok: false, reason: 'missing_password' };

    const { auth } = ctx.state;
    const account = (auth.accounts ?? []).find(a => a.username === uname || a.phone === uname || a.email === uname);
    const fail = (reason: string): AuthResult => {
      ctx.state = {
        ...ctx.state,
        isLoggedIn: false,
        loginUser: null,
        auth: {
          ...auth,
          lastLoginHint: reason,
          loginAttempts: [...(auth.loginAttempts || []), { username: uname, password: pwd, ok: false, at: now, reason }],
        },
      };
      return { ok: false, reason };
    };
    if (!account) return fail('no_account');
    if (String(account.password) !== pwd) return fail('wrong_password');

    ctx.state = {
      ...ctx.state,
      isLoggedIn: true,
      loginUser: { username: account.username, password: account.password, phone: account.phone, email: account.email },
      userProfile: account.name && account.phone
        ? buildUserProfile(String(account.name), String(account.phone), String(pointsExpireDate ?? ''))
        : ctx.state.userProfile,
      auth: {
        ...auth,
        lastLoginHint: 'success',
        loginAttempts: [...(auth.loginAttempts || []), { username: uname, password: pwd, ok: true, at: now }],
      },
    };
    return { ok: true };
  },

  registerAccount(ctx, [payload, pointsExpireDate], { now }): AuthResult {
    const p = (payload ?? {}) as Record<string, unknown>;
    const uname = str(p.username);
    const pwd = str(p.password);
    const name = str(p.name);
    const idNo = str(p.idNo);
    const phone = str(p.phone);
    const email = str(p.email);
    if (!uname || pwd.length < 6 || !name || !idNo || !phone) return { ok: false, reason: 'invalid' };

    const { auth } = ctx.state;
    const accounts = auth.accounts ?? [];
    if (accounts.some(a => a.username === uname || a.phone === phone || (email && a.email === email))) {
      return { ok: false, reason: 'exists' };
    }
    ctx.state = {
      ...ctx.state,
      auth: {
        ...auth,
        accounts: [...accounts, { username: uname, password: pwd, name, idNo, phone, email }],
        lastLoginHint: 'registered',
        loginAttempts: [...(auth.loginAttempts || []), { username: uname, password: pwd, ok: true, at: now, reason: 'registered' }],
      },
      isLoggedIn: true,
      loginUser: { username: uname, password: pwd, phone, email },
      userProfile: buildUserProfile(name, phone, String(pointsExpireDate ?? '')),
      passengers: [{ id: 'p_new_1', name, idType: '身份证', idNo, isDefault: true, ticketType: '成人票' }],
    };
    return { ok: true };
  },

  logout(ctx) {
    ctx.state = { ...ctx.state, isLoggedIn: false, loginUser: null };
  },

  changePassword(ctx, [oldPwd, newPwd]): AuthResult {
    const { loginUser, auth } = ctx.state;
    if (!loginUser) return { ok: false, reason: 'not_logged_in' };
    if (loginUser.password && loginUser.password !== oldPwd) return { ok: false, reason: 'wrong_password' };
    const password = String(newPwd);
    ctx.state = {
      ...ctx.state,
      loginUser: { ...loginUser, password },
      auth: {
        ...auth,
        accounts: (auth.accounts || []).map(a => (a.username === loginUser.username ? { ...a, password } : a)),
      },
    };
    return { ok: true };
  },

  resetPassword(ctx, [phone, newPassword]): boolean {
    const p = str(phone);
    const np = str(newPassword);
    if (!p || np.length < 6) return false;
    const accounts = ctx.state.auth.accounts || [];
    if (!accounts.some(a => a.phone === p)) return false;
    patchAuth(ctx, { accounts: accounts.map(a => (a.phone === p ? { ...a, password: np } : a)) });
    return true;
  },

  /** The page draws the code (seeded RandomService) and sends the SMS. */
  issueResetCode(ctx, [phone, code], { now }) {
    patchAuth(ctx, {
      resetVerification: { phone: str(phone), code: String(code), issuedAt: now, expiresInSec: 300, used: false },
    });
  },

  resetPasswordWithCode(ctx, [phone, idNo, code, newPassword], { now }): AuthResult {
    const p = str(phone);
    const id = str(idNo);
    const c = str(code);
    const np = str(newPassword);
    const { auth } = ctx.state;
    const accounts = auth.accounts || [];
    const account = accounts.find(a => a.phone === p);
    if (!account) return { ok: false, reason: 'no_account' };
    if (account.idNo !== id) return { ok: false, reason: 'id_mismatch' };

    const rv = auth.resetVerification;
    const attempts = [...(auth.resetVerificationAttempts || [])];
    const fail = (reason: string): AuthResult => {
      attempts.push({ phone: p, code: c, ok: false, at: now, reason });
      patchAuth(ctx, { resetVerificationAttempts: attempts });
      return { ok: false, reason };
    };
    if (!rv || rv.phone !== p) return fail('no_code');
    if (rv.used) return fail('code_used');
    if (now > rv.issuedAt + rv.expiresInSec * 1000) return fail('code_expired');
    if (rv.code !== c) return fail('code_wrong');
    if (np.length < 6) return fail('invalid_password');

    attempts.push({ phone: p, code: c, ok: true, at: now });
    patchAuth(ctx, {
      accounts: accounts.map(a => (a.phone === p ? { ...a, password: np } : a)),
      resetVerification: { ...rv, used: true },
      resetVerificationAttempts: attempts,
    });
    return { ok: true };
  },
};

export function createRailway12306Module(): AppModule<RailwayDeviceState> {
  return {
    appId: 'railway12306',
    loadCatalog(root) {
      const json = JSON.parse(
        readFileSync(join(root, 'apps', 'Railway12306', 'data', 'catalog', 'trainCatalog.json'), 'utf8'),
      ) as CatalogJson;
      return { collections: new Map(), extras: { trains: createTrainCatalog(json) } };
    },
    materialize() {},
    exportState: ctx => ctx.state,
    importState(raw, catalog) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new DeviceError(400, 'railway12306 state must be an object');
      }
      const source = raw as Record<string, unknown>;
      const unknown = Object.keys(source).filter((k) => !ALLOWED_IMPORT_KEYS.has(k));
      if (unknown.length > 0) {
        throw new DeviceError(400, `railway12306 state has unsupported key(s): ${unknown.join(', ')}`);
      }

      const state: Record<string, unknown> = {};
      for (const key of RAILWAY_STATE_KEYS) {
        if (key === 'seatInventory' || key === 'clock') continue;
        if (Object.prototype.hasOwnProperty.call(source, key)) {
          state[key] = source[key];
        }
      }

      if (source.seatInventory !== undefined) {
        if (!source.seatInventory || typeof source.seatInventory !== 'object' || Array.isArray(source.seatInventory)) {
          throw new DeviceError(400, 'railway12306 seatInventory must be an object');
        }
        const normalized: Record<string, number> = {};
        const tc = trainCatalog(catalog);
        for (const [rawKey, rawVal] of Object.entries(source.seatInventory as Record<string, unknown>)) {
          const normKey = tc.normalizeInventoryKey(rawKey);
          if (!normKey) {
            throw new DeviceError(400, `invalid railway12306 seatInventory key: ${rawKey}`);
          }
          const count = rawVal;
          if (typeof count !== 'number' || !Number.isInteger(count) || count < -1) {
            throw new DeviceError(400, `invalid railway12306 seatInventory count for ${rawKey}: ${String(rawVal)}`);
          }
          normalized[normKey] = count;
        }
        state.seatInventory = normalized;
      }

      if (source.clock !== undefined && source.clock !== null) {
        if (typeof source.clock !== 'object' || Array.isArray(source.clock)) {
          throw new DeviceError(400, 'railway12306 clock must be an object');
        }
        const c = source.clock as Partial<CatalogClock>;
        const today = String(c.today ?? '');
        const nowHHmm = String(c.nowHHmm ?? '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !/^\d{2}:\d{2}$/.test(nowHHmm)) {
          throw new DeviceError(400, 'railway12306 clock needs today (YYYY-MM-DD) and nowHHmm (HH:mm)');
        }
        state.clock = { today, nowHHmm };
      }

      return state as unknown as RailwayDeviceState;
    },
    commands,
    queries: {
      /** Direct trains; `null` = the catalog does not cover this OD (page falls back to the live API). */
      directTrains(ctx, args) {
        return trainCatalog(ctx.catalog).queryDirect(
          String(args.from ?? ''),
          String(args.to ?? ''),
          String(args.date ?? ''),
          resolveClock(ctx, args),
          makeSeatCountResolver(ctx),
        );
      },
      /** Stop list by internal train number; `null` = train not in the catalog. */
      trainStops(ctx, args) {
        return trainCatalog(ctx.catalog).trainStops(String(args.trainNo ?? ''));
      },
      /** Transfer plans; `null` = not covered. */
      transferPlans(ctx, args) {
        return trainCatalog(ctx.catalog).queryTransfer(
          String(args.from ?? ''),
          String(args.to ?? ''),
          String(args.date ?? ''),
          resolveClock(ctx, args),
          makeSeatCountResolver(ctx),
        );
      },
    },
  };
}
