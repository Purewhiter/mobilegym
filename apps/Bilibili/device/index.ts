/**
 * Bilibili on the device server.
 *
 * The catalog (videos, tags, online counts, comments, authors, commenters,
 * rankings: ~90MB of JSON) is loaded once per server process and shared by
 * every session, instead of being fetched and parsed by every page. It is
 * read-only: user interactions never rewrite catalog records, so every query
 * here reads the catalog alone.
 *
 * Session state is the user's own data (`user` + `settings`), in the same
 * shape as before, so `__SIM__.getState().apps.bilibili` and every bench judge
 * keep working unchanged. Commands are the former store actions.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog, type DeviceRecord } from '../../../device/engine';
import { createBilibiliAssetResolver } from '../data/assets';
import type {
  BilibiliSettings,
  BilibiliUser,
  BilibiliVideo,
  CommentReply,
  RankingVideo,
  UserInfo,
} from '../types';

export interface BilibiliDeviceState {
  user: BilibiliUser;
  settings: BilibiliSettings;
}

type Ctx = AppContext<BilibiliDeviceState>;

export const BILIBILI_STATE_KEYS = ['user', 'settings'] as const satisfies readonly (keyof BilibiliDeviceState)[];
const IGNORED_BILIBILI_PAGE_KEYS = ['activeVideoId', '_temp', 'homeTabs', 'recommendedUp', 'shopItems'] as const;
const ALLOWED_BILIBILI_KEYS = new Set<string>([...BILIBILI_STATE_KEYS, ...IGNORED_BILIBILI_PAGE_KEYS]);

const normName = (value: unknown): string => String(value ?? '').trim().toLowerCase().replace(/ /g, '');

interface VideoComments {
  comments: CommentReply[];
  count: number;
}

interface BilibiliCatalogExtras {
  dataDir: string;
  resolveUrl: (raw: unknown) => unknown;
  tags: Record<string, string[]>;
  online: Record<string, string>;
  /** Lazily loaded on first `videoDetail` call (~37 MB). */
  comments: Record<string, VideoComments> | null;
  /** Lazily loaded on first `profile` fallback miss (~32 MB). */
  commenters: Map<string, UserInfo> | null;
  /** Author list in file order (search walks it). */
  authorList: UserInfo[];
  authorByName: Map<string, UserInfo>;
  authorByNormName: Map<string, { mid: string; author: UserInfo }>;
  videosByAuthor: Map<string, BilibiliVideo[]>;
  rankings: Record<string, RankingVideo[]>;
  titleToBvid: Map<string, string>;
  /** Home "recommend" ids, the fallback for related videos. */
  recommendIds: string[];
}

// ── Catalog ─────────────────────────────────────────────────────────

/** Mutate a freshly parsed JSON tree in-place to resolve asset URLs without cloning millions of nodes. */
function resolveInPlace<T>(value: T, resolveUrl: (raw: unknown) => unknown): T {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item === 'string') {
        const next = resolveUrl(item);
        if (next !== item) value[i] = next;
      } else if (item && typeof item === 'object') {
        resolveInPlace(item, resolveUrl);
      }
    }
    return value;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      const child = record[key];
      if (typeof child === 'string') {
        const next = resolveUrl(child);
        if (next !== child) record[key] = next;
      } else if (child && typeof child === 'object') {
        resolveInPlace(child, resolveUrl);
      }
    }
  }
  return value;
}

function getComments(ex: BilibiliCatalogExtras): Record<string, VideoComments> {
  if (!ex.comments) {
    ex.comments = resolveInPlace(
      JSON.parse(readFileSync(join(ex.dataDir, 'videoComments.json'), 'utf8')) as Record<string, VideoComments>,
      ex.resolveUrl,
    );
  }
  return ex.comments;
}

function getCommenters(ex: BilibiliCatalogExtras): Map<string, UserInfo> {
  if (!ex.commenters) {
    const parsed = resolveInPlace(
      JSON.parse(readFileSync(join(ex.dataDir, 'commenters.json'), 'utf8')) as Record<string, UserInfo>,
      ex.resolveUrl,
    );
    ex.commenters = new Map(Object.entries(parsed));
  }
  return ex.commenters;
}

function loadCatalog(root: string, cdnBase: string): Catalog {
  const dataDir = join(root, 'apps', 'Bilibili', 'data');
  const { resolveUrl } = createBilibiliAssetResolver(cdnBase);
  const readRaw = <T,>(name: string) => JSON.parse(readFileSync(join(dataDir, name), 'utf8')) as T;
  const readResolved = <T,>(name: string) => resolveInPlace(readRaw<T>(name), resolveUrl);

  const videos = readResolved<BilibiliVideo[]>('videos.json');
  const authors = readResolved<Record<string, UserInfo>>('authors.json');
  const recommend = readRaw<BilibiliVideo[]>('recommend.json');
  const rankings = readResolved<Record<string, RankingVideo[]>>('rankings.json');

  const videosById = new Map<string, DeviceRecord>();
  const videosByAuthor = new Map<string, BilibiliVideo[]>();
  for (const video of videos) {
    videosById.set(video.id, video as unknown as DeviceRecord);
    const authorName = String(video.author ?? '').trim();
    if (authorName) {
      let bucket = videosByAuthor.get(authorName);
      if (!bucket) {
        bucket = [];
        videosByAuthor.set(authorName, bucket);
      }
      bucket.push(video);
    }
  }

  const authorsById = new Map<string, DeviceRecord>();
  const authorByName = new Map<string, UserInfo>();
  const authorByNormName = new Map<string, { mid: string; author: UserInfo }>();
  for (const [mid, author] of Object.entries(authors)) {
    authorsById.set(mid, { ...author, id: mid } as unknown as DeviceRecord);
    if (!authorByName.has(author.name)) authorByName.set(author.name, author);
    const normalized = normName(author.name);
    if (normalized && !authorByNormName.has(normalized)) {
      authorByNormName.set(normalized, { mid, author });
    }
  }

  const titleToBvid = new Map<string, string>();
  for (const items of Object.values(rankings)) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const bvid = item.id;
      const titleKey = String(item.title ?? '').trim();
      if (bvid && titleKey && !titleToBvid.has(titleKey)) {
        titleToBvid.set(titleKey, String(bvid));
      }
    }
  }

  const extras: BilibiliCatalogExtras = {
    dataDir,
    resolveUrl,
    tags: readRaw('videoTags.json'),
    online: readRaw('videoOnline.json'),
    comments: null,
    commenters: null,
    authorList: Object.values(authors),
    authorByName,
    authorByNormName,
    videosByAuthor,
    rankings,
    titleToBvid,
    recommendIds: recommend.map(v => v.id),
  };
  return {
    collections: new Map([
      ['videos', { order: videos.map(v => v.id), byId: videosById }],
      ['authors', { order: Object.keys(authors), byId: authorsById }],
    ]),
    extras: extras as unknown as Record<string, unknown>,
  };
}

const extras = (ctx: Ctx) => ctx.catalog.extras as unknown as BilibiliCatalogExtras;
const videoCollection = (ctx: Ctx) => ctx.catalog.collections.get('videos')!;
const videoById = (ctx: Ctx, id: string) => videoCollection(ctx).byId.get(id) as unknown as BilibiliVideo | undefined;

/** Catalog author record as the page knows it (no engine `id` field). */
function authorById(ctx: Ctx, mid: string): UserInfo | undefined {
  const record = ctx.catalog.collections.get('authors')!.byId.get(mid);
  if (!record) return undefined;
  const { id: _id, ...author } = record;
  return author as unknown as UserInfo;
}

const strArray = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** `{ id -> video }` for the given ids that exist in the catalog. */
function videoMap(ctx: Ctx, ids: Iterable<string>): Record<string, BilibiliVideo> {
  const out: Record<string, BilibiliVideo> = {};
  for (const id of ids) {
    const video = videoById(ctx, id);
    if (video) out[id] = video;
  }
  return out;
}

// ── Commands (one per store action) ─────────────────────────────────

function deepSet<T extends Record<string, unknown>>(obj: T, path: string, value: string | boolean): T {
  const keys = path.split('.');
  if (keys.length === 1) return { ...obj, [keys[0]!]: value } as T;
  const [head, ...rest] = keys;
  const next =
    obj[head!] != null && typeof obj[head!] === 'object' && !Array.isArray(obj[head!])
      ? (obj[head!] as Record<string, unknown>)
      : {};
  return { ...obj, [head!]: deepSet(next, rest.join('.'), value) } as T;
}

/** Command args travel as JSON, so an omitted `title` arrives as `null`; keep it omitted. */
const subscription = (id: unknown, title: unknown) =>
  (title == null ? { id: String(id) } : { id: String(id), title: String(title) });

function setUser(ctx: Ctx, user: BilibiliUser): void {
  ctx.state = { ...ctx.state, user };
}

const commands: AppModule<BilibiliDeviceState>['commands'] = {
  /** `unset`: keys the page set to `undefined` (JSON cannot carry them); they are removed. */
  updateUser(ctx, [updates, unset]) {
    const user: Record<string, unknown> = { ...ctx.state.user, ...(updates as Partial<BilibiliUser>) };
    for (const key of strArray(unset)) delete user[key];
    setUser(ctx, user as unknown as BilibiliUser);
  },
  setSetting(ctx, [path, value]) {
    ctx.state = {
      ...ctx.state,
      settings: deepSet(
        ctx.state.settings as unknown as Record<string, unknown>,
        String(path),
        value as string | boolean,
      ) as unknown as BilibiliSettings,
    };
  },
  toggleFollow(ctx, [id]) {
    const mid = String(id);
    const user = ctx.state.user;
    const currentList = user.followingList || [];
    const isFollowing = currentList.some(u => String(u.mid) === mid);
    const newList = isFollowing
      ? currentList.filter(u => String(u.mid) !== mid)
      : [...currentList, { mid, name: `用户${mid}`, face: '', sign: '' }];
    setUser(ctx, { ...user, followingList: newList, following: newList.length });
  },
  toggleLike(ctx, [vid]) {
    const user = ctx.state.user;
    const id = String(vid);
    const liked = (user.likedVideoIds || []).includes(id);
    const disliked = (user.dislikedVideoIds || []).includes(id);
    let newLiked = [...(user.likedVideoIds || [])];
    let newDisliked = [...(user.dislikedVideoIds || [])];
    if (liked) {
      newLiked = newLiked.filter(v => v !== id);
    } else {
      newLiked.push(id);
      if (disliked) newDisliked = newDisliked.filter(v => v !== id);
    }
    setUser(ctx, { ...user, likedVideoIds: newLiked, dislikedVideoIds: newDisliked });
  },
  toggleDislike(ctx, [vid]) {
    const user = ctx.state.user;
    const id = String(vid);
    const liked = (user.likedVideoIds || []).includes(id);
    const disliked = (user.dislikedVideoIds || []).includes(id);
    let newLiked = [...(user.likedVideoIds || [])];
    let newDisliked = [...(user.dislikedVideoIds || [])];
    if (disliked) {
      newDisliked = newDisliked.filter(v => v !== id);
    } else {
      newDisliked.push(id);
      if (liked) newLiked = newLiked.filter(v => v !== id);
    }
    setUser(ctx, { ...user, likedVideoIds: newLiked, dislikedVideoIds: newDisliked });
  },
  addCoin(ctx, [vid, count, alsoLike]) {
    const user = ctx.state.user;
    const id = String(vid);
    const n = Number(count);
    const existing = (user.coinedVideoCoins || {})[id] || 0;
    if (existing + n > 2) return { success: false, msg: '投硬币失败~超过投币上限啦~' };
    if (user.coins < n) return { success: false, msg: '硬币不足' };
    const alreadyLiked = (user.likedVideoIds || []).includes(id);
    setUser(ctx, {
      ...user,
      coins: user.coins - n,
      coinedVideoCoins: { ...(user.coinedVideoCoins || {}), [id]: existing + n },
      ...(alsoLike && !alreadyLiked
        ? {
            likedVideoIds: [...(user.likedVideoIds || []), id],
            dislikedVideoIds: (user.dislikedVideoIds || []).filter(v => v !== id),
          }
        : {}),
    });
    return { success: true, msg: '' };
  },
  toggleFav(ctx, [vid]) {
    const user = ctx.state.user;
    const id = String(vid);
    const folders = user.favoritesFolders || [];
    const isFavored = folders.some(f => (f.videoIds || []).includes(id));
    const updatedFolders = isFavored
      ? folders.map(f => ({ ...f, videoIds: (f.videoIds || []).filter(v => v !== id) }))
      : folders.map(f => (f.id === 'fav_default' ? { ...f, videoIds: [...(f.videoIds || []), id] } : f));
    setUser(ctx, { ...user, favoritesFolders: updatedFolders });
  },
  setFavFolders(ctx, [vid, selectedIds]) {
    const user = ctx.state.user;
    const id = String(vid);
    const selected = strArray(selectedIds);
    const updatedFolders = (user.favoritesFolders || []).map(folder => {
      const shouldContain = selected.includes(folder.id);
      const currentIds = folder.videoIds || [];
      const alreadyIn = currentIds.includes(id);
      if (shouldContain && !alreadyIn) return { ...folder, videoIds: [...currentIds, id] };
      if (!shouldContain && alreadyIn) return { ...folder, videoIds: currentIds.filter(v => v !== id) };
      return folder;
    });
    setUser(ctx, { ...user, favoritesFolders: updatedFolders });
  },
  createFavFolder(ctx, [title, description, isPublic], { now }) {
    const user = ctx.state.user;
    const existingIds = new Set((user.favoritesFolders || []).map(f => f.id));
    const baseId = `fav_${now.toString(36)}`;
    let id = baseId;
    for (let suffix = 2; existingIds.has(id); suffix += 1) {
      id = `${baseId}_${suffix}`;
    }
    setUser(ctx, {
      ...user,
      favoritesFolders: [
        {
          id,
          title: String(title),
          isPublic: isPublic == null ? true : Boolean(isPublic),
          videoIds: [],
          ...(description ? { description: String(description) } : {}),
        },
        ...(user.favoritesFolders || []),
      ],
    });
    return id;
  },
  tripleAction(ctx, [vid]) {
    const user = ctx.state.user;
    const id = String(vid);
    let msg = '';
    const liked = (user.likedVideoIds || []).includes(id);
    const coinCount = (user.coinedVideoCoins || {})[id] || 0;
    const isFavored = (user.favoritesFolders || []).some(f => (f.videoIds || []).includes(id));

    const newLiked = [...(user.likedVideoIds || [])];
    const newCoinedVideoCoins = { ...(user.coinedVideoCoins || {}) };
    let newCoins = user.coins;
    const newDisliked = (user.dislikedVideoIds || []).filter(v => v !== id);
    if (!liked) newLiked.push(id);
    if (coinCount < 2) {
      if (user.coins >= 1) {
        newCoinedVideoCoins[id] = coinCount + 1;
        newCoins -= 1;
      } else {
        msg = '硬币不足，仅点赞收藏';
      }
    }
    const updatedFolders = !isFavored
      ? (user.favoritesFolders || []).map(folder =>
          folder.id === 'fav_default' ? { ...folder, videoIds: [...(folder.videoIds || []), id] } : folder,
        )
      : user.favoritesFolders;
    setUser(ctx, {
      ...user,
      likedVideoIds: newLiked,
      dislikedVideoIds: newDisliked,
      coinedVideoCoins: newCoinedVideoCoins,
      coins: newCoins,
      favoritesFolders: updatedFolders,
    });
    return { success: true, msg: msg || '三连成功' };
  },
  toggleAnime(ctx, [id, title]) {
    const user = ctx.state.user;
    const subscribed = (user.subscribedAnime || []).some(a => a.id === id);
    setUser(ctx, {
      ...user,
      subscribedAnime: subscribed
        ? (user.subscribedAnime || []).filter(a => a.id !== id)
        : [...(user.subscribedAnime || []), subscription(id, title)],
    });
  },
  toggleDrama(ctx, [id, title]) {
    const user = ctx.state.user;
    const subscribed = (user.subscribedDramas || []).some(d => d.id === id);
    setUser(ctx, {
      ...user,
      subscribedDramas: subscribed
        ? (user.subscribedDramas || []).filter(d => d.id !== id)
        : [...(user.subscribedDramas || []), subscription(id, title)],
    });
  },
  addSearchHistory(ctx, [keyword]) {
    const trimmed = String(keyword ?? '').trim();
    if (!trimmed) return;
    const user = ctx.state.user;
    const history = user.searchHistory || [];
    setUser(ctx, { ...user, searchHistory: [trimmed, ...history.filter(h => h !== trimmed)].slice(0, 10) });
  },
  clearSearchHistory(ctx) {
    setUser(ctx, { ...ctx.state.user, searchHistory: [] });
  },
};

// ── Queries (catalog only) ──────────────────────────────────────────

const queries: AppModule<BilibiliDeviceState>['queries'] = {
  /**
   * Videos by id. `order: 'ids'` keeps the given order (missing ids dropped);
   * `order: 'catalog'` returns them in catalog order, like filtering the full list.
   */
  videos(ctx, args) {
    const ids = strArray(args.ids);
    if (args.order === 'catalog') {
      const wanted = new Set(ids);
      return videoCollection(ctx).order.filter(id => wanted.has(id)).map(id => videoById(ctx, id)!);
    }
    return ids.map(id => videoById(ctx, id)).filter(Boolean);
  },

  /** Catalog authors by mid (`{ mid -> author }`, unknown mids omitted). */
  authors(ctx, args) {
    const out: Record<string, UserInfo> = {};
    for (const mid of strArray(args.mids)) {
      const author = authorById(ctx, mid);
      if (author) out[mid] = author;
    }
    return out;
  },

  /** Lookup a catalog author by normalized display name (`{ mid, author }` or `null`). */
  authorByName(ctx, args) {
    const key = normName(args.name);
    if (!key) return null;
    return extras(ctx).authorByNormName.get(key) ?? null;
  },

  /** All catalog videos uploaded by `author` (exact trimmed author display name). */
  videosByAuthor(ctx, args) {
    const author = String(args.author ?? '').trim();
    if (!author) return [];
    return extras(ctx).videosByAuthor.get(author) ?? [];
  },

  /** Resolve a ranking video title (trimmed) to its bvid, or `null` if absent. */
  bvidByTitle(ctx, args) {
    const title = String(args.title ?? '').trim();
    if (!title) return null;
    return extras(ctx).titleToBvid.get(title) ?? null;
  },

  /** A profile (author, else commenter) with its uploads merged with full video records. */
  profile(ctx, args) {
    const mid = String(args.mid ?? '');
    const user = authorById(ctx, mid) ?? getCommenters(extras(ctx)).get(mid);
    if (!user) return { user: null, videos: [] };
    const videos = (user.videos || []).map(v => {
      const full = videoById(ctx, v.id);
      return full ? { ...v, ...full } : v;
    });
    return { user, videos };
  },

  /** Everything the video page shows from the catalog. */
  videoDetail(ctx, args) {
    const bvid = String(args.bvid ?? '');
    const collection = videoCollection(ctx);
    const direct = videoById(ctx, bvid);
    if (!direct && args.strict) return null;
    const video = direct ?? videoById(ctx, collection.order[0]!);
    if (!video) return null;
    const ex = extras(ctx);

    // Related: same partition first, then the home recommend list.
    const related: BilibiliVideo[] = [];
    const exclude = new Set<string>([video.id]);
    if (video.partition) {
      for (const id of collection.order) {
        if (related.length >= 5) break;
        const candidate = videoById(ctx, id)!;
        if (exclude.has(id) || candidate.partition !== video.partition) continue;
        related.push(candidate);
        exclude.add(id);
      }
    }
    for (const id of ex.recommendIds) {
      if (related.length >= 5) break;
      if (exclude.has(id)) continue;
      const full = videoById(ctx, id);
      if (full) {
        related.push(full);
        exclude.add(id);
      }
    }

    const author = video.author ? ex.authorByName.get(video.author) ?? null : null;
    const comments = getComments(ex);
    return {
      bvid,
      video,
      related,
      tags: ex.tags[bvid] ?? [],
      online: ex.online[bvid] ?? null,
      comments: comments[bvid] ?? null,
      author,
    };
  },

  /** Videos in a partition: `names` are the partition aliases, `label` the raw route label. */
  partition(ctx, args) {
    const label = String(args.label ?? '');
    if (!label) return [];
    const names = strArray(args.names);
    return videoCollection(ctx).order.map(id => videoById(ctx, id)!).filter(video =>
      (video.partition && names.includes(video.partition))
      || names.some(name => video.partition?.includes(name))
      || video.desc === label
      || video.partition === label,
    );
  },

  /** Ranking lists for `keys`, plus the full records of every listed video. */
  rankings(ctx, args) {
    const all = extras(ctx).rankings;
    const keys = args.keys === undefined ? Object.keys(all) : strArray(args.keys);
    const rankings: Record<string, RankingVideo[]> = {};
    const ids = new Set<string>();
    for (const key of keys) {
      const list = all[key];
      if (!list) continue;
      rankings[key] = list;
      for (const item of list) ids.add(item.id);
    }
    return { rankings, videosById: videoMap(ctx, ids) };
  },

  /**
   * Search: videos by title/author, authors by name, anime and movie ranking
   * entries by title. Highlighting stays on the page.
   */
  search(ctx, args) {
    const q = String(args.q ?? '').toLowerCase();
    if (!q) return { videos: [], users: [], animes: [], movies: [], authorFaces: {}, videosById: {} };
    const ex = extras(ctx);
    const videos = videoCollection(ctx).order.map(id => videoById(ctx, id)!).filter(v =>
      (v.title ?? '').toLowerCase().includes(q) || v.author?.toLowerCase().includes(q),
    );
    const users = ex.authorList.filter(u => u.name.toLowerCase().includes(q));
    const rankingHits = (keys: string[]) =>
      keys.flatMap(key => ex.rankings[key] || []).filter(v => v.title?.toLowerCase().includes(q)).map(v => {
        const full = videoById(ctx, v.id);
        return { ...v, ...(full || {}) };
      });

    // Author avatars for video rows, and full records for the top user card.
    const authorFaces: Record<string, string> = {};
    for (const video of videos) {
      const name = video.author || '';
      if (name in authorFaces) continue;
      const author = ex.authorByName.get(name);
      if (author) authorFaces[name] = author.face;
    }
    const topUserVideoIds = (users[0]?.videos || []).slice(0, 3).map(v => v.id);
    return {
      videos,
      users,
      animes: rankingHits(['番剧', '国创']),
      movies: rankingHits(['电影', '电视剧', '纪录片']),
      authorFaces,
      videosById: videoMap(ctx, topUserVideoIds),
    };
  },
};

export function createBilibiliModule(options: { cdnBase: string }): AppModule<BilibiliDeviceState> {
  return {
    appId: 'bilibili',
    loadCatalog: root => loadCatalog(root, options.cdnBase),
    materialize() {},
    exportState: ctx => ctx.state,
    importState(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new DeviceError(400, 'bilibili state must be an object');
      }
      const source = raw as Record<string, unknown>;
      const unknown = Object.keys(source).filter((k) => !ALLOWED_BILIBILI_KEYS.has(k));
      if (unknown.length > 0) {
        throw new DeviceError(400, `bilibili state has unsupported key(s): ${unknown.join(', ')}`);
      }
      if (source.user !== undefined && (!source.user || typeof source.user !== 'object' || Array.isArray(source.user))) {
        throw new DeviceError(400, 'bilibili state.user must be an object');
      }
      if (source.settings !== undefined && (!source.settings || typeof source.settings !== 'object' || Array.isArray(source.settings))) {
        throw new DeviceError(400, 'bilibili state.settings must be an object');
      }
      const state: Record<string, unknown> = {};
      for (const key of BILIBILI_STATE_KEYS) state[key] = source[key];
      return state as unknown as BilibiliDeviceState;
    },
    commands,
    queries,
  };
}
