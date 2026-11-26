/**
 * Spotify on the device server.
 *
 * The read-only catalog (~1.8MB: categories, playlist / artist / album tracks,
 * offline search results) is loaded once per server process with CDN URLs
 * resolved server-side and shared across every session.
 *
 * Session state is the user's library and player (accounts, current track,
 * queue, likes, follows, playlists, history, settings) in the same shape as
 * before, so `__SIM__.getState().apps.spotify` and every bench judge keep
 * working unchanged. Commands are the former store actions; the transitions
 * themselves live in ../logic.ts, which the page store also applies at once.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DeviceError, type AppContext, type AppModule, type Catalog } from '../../../device/engine';
import { createSpotifyAssetResolver } from '../data/assets';
import * as logic from '../logic';
import type { SpotifyState } from '../state';
import type { PlaySource, SpotifyPlaylist, SpotifyTrack } from '../types';

export type SpotifyDeviceState = Omit<SpotifyState, '_temp' | 'pendingPlaylistTrack'>;

export const SPOTIFY_STATE_KEYS = [
  'currentUser', 'accounts', 'currentTrack', 'isPlaying', 'shuffle', 'repeat', 'queue', 'recentPlays',
  'likedSongs', 'followedArtists', 'customPlaylists', 'playHistory', 'settings', 'searchHistory',
] as const satisfies readonly (keyof SpotifyDeviceState)[];

const IGNORED_SPOTIFY_PAGE_KEYS = ['_temp', 'pendingPlaylistTrack'] as const;
const ALLOWED_SPOTIFY_KEYS = new Set<string>([...SPOTIFY_STATE_KEYS, ...IGNORED_SPOTIFY_PAGE_KEYS]);
const ARRAY_STATE_KEYS = [
  'accounts', 'queue', 'recentPlays', 'likedSongs', 'followedArtists', 'customPlaylists', 'playHistory', 'searchHistory',
] as const;
const BOOLEAN_STATE_KEYS = ['isPlaying', 'shuffle'] as const;
const VALID_REPEAT_VALUES = new Set(['off', 'context', 'track']);

export interface ArtistTrackEntry extends SpotifyTrack {
  album?: string;
}

export interface SearchResultEntry {
  songs: SpotifyTrack[];
  artists: { artistId: string; artistName: string; artworkUrl100: string }[];
  albums: { collectionId: string; collectionName: string; artistName: string; artworkUrl100: string }[];
}

export interface AlbumCacheEntry {
  playlist: { id: string; title: string; subtitle: string; cover: string; type: string };
  tracks: SpotifyTrack[];
  albumInfo: { title: string; trackCount: number; year: string };
}

interface SpotifyCatalogExtras {
  categories: Record<string, unknown>;
  playlistTracks: Record<string, SpotifyTrack[]>;
  artistTracks: Record<string, ArtistTrackEntry[]>;
  searchResults: Record<string, SearchResultEntry>;
  albumTracks: Record<string, AlbumCacheEntry>;
  allSearchSongs: SpotifyTrack[];
}

type Ctx = AppContext<SpotifyDeviceState>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function loadCatalog(root: string, cdnBase: string): Catalog {
  const dataDir = join(root, 'apps', 'Spotify', 'data');
  const { resolveDeep } = createSpotifyAssetResolver(cdnBase);
  const read = <T,>(name: string) => resolveDeep(JSON.parse(readFileSync(join(dataDir, name), 'utf8')) as T);

  const categories = read<Record<string, unknown>>('categories.json');
  const playlistTracks = read<Record<string, SpotifyTrack[]>>('playlistTracks.json');
  const artistTracks = read<Record<string, ArtistTrackEntry[]>>('artistTracks.json');
  const searchResults = read<Record<string, SearchResultEntry>>('searchResults.json');
  const albumTracks = read<Record<string, AlbumCacheEntry>>('albumTracks.json');

  const allSearchSongs: SpotifyTrack[] = [];
  for (const entry of Object.values(searchResults)) {
    if (Array.isArray(entry?.songs)) allSearchSongs.push(...entry.songs);
  }

  const extras: SpotifyCatalogExtras = {
    categories,
    playlistTracks,
    artistTracks,
    searchResults,
    albumTracks,
    allSearchSongs,
  };
  return {
    collections: new Map(),
    extras: extras as unknown as Record<string, unknown>,
  };
}

const extras = (ctx: Ctx) => ctx.catalog.extras as unknown as SpotifyCatalogExtras;

const apply = (ctx: Ctx, patch: Partial<SpotifyDeviceState>) => {
  ctx.state = { ...ctx.state, ...patch };
};

const commands: AppModule<SpotifyDeviceState>['commands'] = {
  playTrack(ctx, [track, source], { now }) {
    apply(ctx, logic.playTrack(ctx.state, track as SpotifyTrack, source as PlaySource | null, now));
  },
  setQueueWithTracks(ctx, [tracks, startIndex, source], { now }) {
    apply(ctx, logic.setQueueWithTracks(
      ctx.state, (tracks as SpotifyTrack[]) ?? [], Number(startIndex ?? 0), source as PlaySource | null, now,
    ));
  },
  togglePlay: (ctx) => apply(ctx, logic.togglePlay(ctx.state)),
  toggleShuffle: (ctx) => apply(ctx, logic.toggleShuffle(ctx.state)),
  toggleRepeat: (ctx) => apply(ctx, logic.toggleRepeat(ctx.state)),
  /** Returns `{ removed }` or `{ added }`; the page picks `record` (which record a re-like restores). */
  toggleLike(ctx, [track, record]) {
    const { patch, removed, added } = logic.toggleLike(ctx.state, track as SpotifyTrack, record as SpotifyTrack | null);
    apply(ctx, patch);
    return removed ? { removed } : { added };
  },
  toggleFollowArtist: (ctx, [name]) => apply(ctx, logic.toggleFollowArtist(ctx.state, String(name))),
  addToQueue: (ctx, [track]) => apply(ctx, logic.addToQueue(ctx.state, track as SpotifyTrack)),
  skipToNext: (ctx) => apply(ctx, logic.skip(ctx.state, 1)),
  skipToPrevious: (ctx) => apply(ctx, logic.skip(ctx.state, -1)),
  createPlaylist(ctx, [playlist]) {
    apply(ctx, logic.createPlaylist(ctx.state, playlist as SpotifyPlaylist));
    return playlist;
  },
  addTrackToPlaylist: (ctx, [name, track, newId]) =>
    apply(ctx, logic.addTrackToPlaylist(ctx.state, String(name), track as SpotifyTrack, String(newId))),
  removeTrackFromPlaylist: (ctx, [name, trackId]) =>
    apply(ctx, logic.removeTrackFromPlaylist(ctx.state, String(name), String(trackId))),
  updateTrackCover: (ctx, [trackId, cover]) => apply(ctx, logic.updateTrackCover(ctx.state, String(trackId), String(cover))),
  updateSettings: (ctx, [category, patch]) => apply(ctx, logic.updateSettings(ctx.state, String(category), patch as object)),
  addAccount: (ctx, [user]) => apply(ctx, logic.addAccount(ctx.state, user as SpotifyDeviceState['currentUser'])),
  switchAccount: (ctx, [userId]) => apply(ctx, logic.switchAccount(ctx.state, String(userId))),
  setSearchResults: (ctx, [query, tracks]) =>
    apply(ctx, logic.setSearchResults(ctx.state, String(query), tracks as SpotifyTrack[])),
};

const queries: AppModule<SpotifyDeviceState>['queries'] = {
  categories(ctx, args) {
    const all = extras(ctx).categories;
    if (args.id !== undefined) return all[String(args.id)] ?? null;
    return all;
  },
  playlistTracks(ctx, args) {
    const all = extras(ctx).playlistTracks;
    if (args.id !== undefined) return all[String(args.id)] ?? null;
    return all;
  },
  artistTracks(ctx, args) {
    const all = extras(ctx).artistTracks;
    if (args.artist !== undefined || args.name !== undefined) {
      const key = String(args.artist ?? args.name ?? '').trim().toLowerCase();
      return all[key] ?? null;
    }
    return all;
  },
  searchResults(ctx, args) {
    const all = extras(ctx).searchResults;
    if (args.query !== undefined) {
      const key = String(args.query ?? '').trim().toLowerCase();
      return all[key] ?? null;
    }
    return all;
  },
  albumTracks(ctx, args) {
    const all = extras(ctx).albumTracks;
    if (args.id !== undefined || args.collectionId !== undefined) {
      const key = String(args.id ?? args.collectionId ?? '').trim();
      return all[key] ?? null;
    }
    return all;
  },
  searchLocal(ctx, args) {
    const query = String(args.query ?? '').trim();
    if (!query) return [];
    const entry = extras(ctx).searchResults[query.toLowerCase()];
    const songs = Array.isArray(entry?.songs) ? entry.songs : [];
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(0, Math.floor(args.limit))
      : null;
    return limit === null ? songs : songs.slice(0, limit);
  },
  searchSongCounts(ctx, args) {
    const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
    const results = extras(ctx).searchResults;
    const out: Record<string, number> = {};
    for (const key of keys) {
      const entry = results[key];
      out[key] = Array.isArray(entry?.songs) ? entry.songs.length : 0;
    }
    return out;
  },
  albumInfo(ctx, args) {
    const query = String(args.albumName ?? '').trim().toLowerCase();
    const ex = extras(ctx);
    const entry = ex.searchResults[query];
    if (!entry || !Array.isArray(entry.albums)) return null;
    for (const album of entry.albums) {
      const cid = String(album.collectionId ?? '');
      const albumData = ex.albumTracks[cid];
      if (albumData && isPlainObject(albumData.albumInfo)) {
        return albumData.albumInfo;
      }
    }
    return null;
  },
  allCatalogTracks(ctx) {
    return extras(ctx).allSearchSongs;
  },
  resolvePlaylistTracks(ctx, args) {
    const trackIds = Array.isArray(args.trackIds) ? args.trackIds.map(String) : [];
    const extraTracks = Array.isArray(args.extraTracks) ? (args.extraTracks as SpotifyTrack[]) : [];
    const byId = new Map<string, SpotifyTrack>();
    const add = (track: unknown) => {
      if (!isPlainObject(track)) return;
      const tid = String(track.id ?? '').trim();
      if (tid && !byId.has(tid)) byId.set(tid, track as unknown as SpotifyTrack);
    };
    if (ctx.state) {
      add(ctx.state.currentTrack);
      for (const list of [ctx.state.queue, ctx.state.recentPlays, ctx.state.likedSongs]) {
        if (Array.isArray(list)) for (const t of list) add(t);
      }
    }
    for (const t of extras(ctx).allSearchSongs) add(t);
    for (const t of extraTracks) add(t);
    const resolved: SpotifyTrack[] = [];
    for (const id of trackIds) {
      const found = byId.get(id);
      if (found) resolved.push(found);
    }
    return resolved;
  },
};

export function createSpotifyModule(options: { cdnBase?: string } = {}): AppModule<SpotifyDeviceState> {
  const cdnBase = options.cdnBase ?? '/cdn';
  return {
    appId: 'spotify',
    loadCatalog: root => loadCatalog(root, cdnBase),
    materialize() {},
    exportState: ctx => ctx.state,
    importState(raw) {
      if (!isPlainObject(raw)) {
        throw new DeviceError(400, 'spotify state must be an object');
      }
      const unknown = Object.keys(raw).filter(k => !ALLOWED_SPOTIFY_KEYS.has(k));
      if (unknown.length > 0) {
        throw new DeviceError(400, `spotify state has unsupported key(s): ${unknown.join(', ')}`);
      }
      for (const key of ARRAY_STATE_KEYS) {
        if (raw[key] !== undefined && !Array.isArray(raw[key])) {
          throw new DeviceError(400, `spotify state.${key} must be an array`);
        }
      }
      for (const key of BOOLEAN_STATE_KEYS) {
        if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
          throw new DeviceError(400, `spotify state.${key} must be a boolean`);
        }
      }
      if (raw.repeat !== undefined && (typeof raw.repeat !== 'string' || !VALID_REPEAT_VALUES.has(raw.repeat))) {
        throw new DeviceError(400, 'spotify state.repeat must be "off", "context", or "track"');
      }
      if (raw.settings !== undefined && !isPlainObject(raw.settings)) {
        throw new DeviceError(400, 'spotify state.settings must be an object');
      }
      if (raw.currentUser !== undefined && raw.currentUser !== null && !isPlainObject(raw.currentUser)) {
        throw new DeviceError(400, 'spotify state.currentUser must be an object or null');
      }
      if (raw.currentTrack !== undefined && raw.currentTrack !== null && !isPlainObject(raw.currentTrack)) {
        throw new DeviceError(400, 'spotify state.currentTrack must be an object or null');
      }
      const state: Record<string, unknown> = {};
      for (const key of SPOTIFY_STATE_KEYS) state[key] = raw[key];
      return state as unknown as SpotifyDeviceState;
    },
    commands,
    queries,
  };
}
