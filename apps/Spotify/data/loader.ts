/**
 * Spotify catalog client facade.
 *
 * The catalog (categories, playlist / artist / album tracks, offline search
 * results: ~1.8MB) lives in the device server (`apps/Spotify/device`) with CDN
 * URLs resolved server-side, so Vite no longer bundles these JSON files into
 * the frontend assets. In-memory caches reset automatically whenever
 * `DeviceClient.generation()` advances (new episode / session reset).
 */

import { DeviceClient } from '../../../os/device/DeviceClient';
import { runDeviceQuery } from '../../../os/device/deviceStore';
import type { SpotifyTrack } from '../types';
import type { AlbumCacheEntry, ArtistTrackEntry, SearchResultEntry } from '../device';

export type CategoryDataMap = Record<string, any>;
export type PlaylistTracksMap = Record<string, SpotifyTrack[]>;
export type { ArtistTrackEntry, SearchResultEntry, AlbumCacheEntry };
export type ArtistTracksMap = Record<string, ArtistTrackEntry[]>;   // key: lowercase artist name
export type SearchResultsMap = Record<string, SearchResultEntry>;    // key: lowercase search term
export type AlbumTracksMap = Record<string, AlbumCacheEntry>;        // key: iTunes collectionId string

let cacheGeneration = -1;

let categoryCache: CategoryDataMap | null = null;
let categoryInflight: Promise<CategoryDataMap> | null = null;

let playlistTracksCache: PlaylistTracksMap | null = null;
let playlistTracksInflight: Promise<PlaylistTracksMap> | null = null;

let artistTracksCache: ArtistTracksMap | null = null;
let artistTracksInflight: Promise<ArtistTracksMap> | null = null;

let searchResultsCache: SearchResultsMap | null = null;
let searchResultsInflight: Promise<SearchResultsMap> | null = null;

let albumTracksCache: AlbumTracksMap | null = null;
let albumTracksInflight: Promise<AlbumTracksMap> | null = null;

const artistTracksByKey = new Map<string, ArtistTrackEntry[] | null>();
const searchResultsByKey = new Map<string, SearchResultEntry | null>();
const albumTracksByKey = new Map<string, AlbumCacheEntry | null>();

function syncCacheGeneration(): number {
  const gen = DeviceClient.generation();
  if (cacheGeneration !== gen) {
    clearCache();
    cacheGeneration = gen;
  }
  return gen;
}

export function clearCache() {
  cacheGeneration = DeviceClient.generation();
  categoryCache = null;
  categoryInflight = null;
  playlistTracksCache = null;
  playlistTracksInflight = null;
  artistTracksCache = null;
  artistTracksInflight = null;
  searchResultsCache = null;
  searchResultsInflight = null;
  albumTracksCache = null;
  albumTracksInflight = null;
  artistTracksByKey.clear();
  searchResultsByKey.clear();
  albumTracksByKey.clear();
}

export async function loadCategories(): Promise<CategoryDataMap> {
  const gen = syncCacheGeneration();
  if (categoryCache) return categoryCache;
  if (categoryInflight) return categoryInflight;

  const inflight = runDeviceQuery<CategoryDataMap>('spotify', 'categories', {})
    .then((json) => {
      if (DeviceClient.generation() === gen) {
        categoryCache = json;
      }
      return json;
    })
    .catch((err) => {
      if (categoryInflight === inflight) categoryInflight = null;
      throw err;
    });
  categoryInflight = inflight;
  return inflight;
}

export function getCategoriesSync(): CategoryDataMap | null {
  syncCacheGeneration();
  return categoryCache;
}

export async function loadPlaylistTracks(): Promise<PlaylistTracksMap> {
  const gen = syncCacheGeneration();
  if (playlistTracksCache) return playlistTracksCache;
  if (playlistTracksInflight) return playlistTracksInflight;

  const inflight = runDeviceQuery<PlaylistTracksMap>('spotify', 'playlistTracks', {})
    .then((json) => {
      if (DeviceClient.generation() === gen) {
        playlistTracksCache = json;
      }
      return json;
    })
    .catch((err) => {
      if (playlistTracksInflight === inflight) playlistTracksInflight = null;
      throw err;
    });
  playlistTracksInflight = inflight;
  return inflight;
}

export function getPlaylistTracksSync(): PlaylistTracksMap | null {
  syncCacheGeneration();
  return playlistTracksCache;
}

export async function loadArtistTracks(): Promise<ArtistTracksMap> {
  const gen = syncCacheGeneration();
  if (artistTracksCache) return artistTracksCache;
  if (artistTracksInflight) return artistTracksInflight;

  const inflight = runDeviceQuery<ArtistTracksMap>('spotify', 'artistTracks', {})
    .then((json) => {
      if (DeviceClient.generation() === gen) {
        artistTracksCache = json;
      }
      return json;
    })
    .catch((err) => {
      if (artistTracksInflight === inflight) artistTracksInflight = null;
      throw err;
    });
  artistTracksInflight = inflight;
  return inflight;
}

export async function loadArtistTracksByName(artist: string): Promise<ArtistTrackEntry[] | null> {
  const gen = syncCacheGeneration();
  const key = artist.trim().toLowerCase();
  if (!key) return null;
  if (artistTracksCache) return artistTracksCache[key] ?? null;
  if (artistTracksByKey.has(key)) return artistTracksByKey.get(key) ?? null;
  const result = await runDeviceQuery<ArtistTrackEntry[] | null>('spotify', 'artistTracks', { artist: key });
  if (DeviceClient.generation() === gen) {
    artistTracksByKey.set(key, result ?? null);
  }
  return result ?? null;
}

export async function loadSearchResults(): Promise<SearchResultsMap> {
  const gen = syncCacheGeneration();
  if (searchResultsCache) return searchResultsCache;
  if (searchResultsInflight) return searchResultsInflight;

  const inflight = runDeviceQuery<SearchResultsMap>('spotify', 'searchResults', {})
    .then((json) => {
      if (DeviceClient.generation() === gen) {
        searchResultsCache = json;
      }
      return json;
    })
    .catch((err) => {
      if (searchResultsInflight === inflight) searchResultsInflight = null;
      throw err;
    });
  searchResultsInflight = inflight;
  return inflight;
}

export async function loadSearchResultByQuery(query: string): Promise<SearchResultEntry | null> {
  const gen = syncCacheGeneration();
  const key = query.trim().toLowerCase();
  if (!key) return null;
  if (searchResultsCache) return searchResultsCache[key] ?? null;
  if (searchResultsByKey.has(key)) return searchResultsByKey.get(key) ?? null;
  const result = await runDeviceQuery<SearchResultEntry | null>('spotify', 'searchResults', { query: key });
  if (DeviceClient.generation() === gen) {
    searchResultsByKey.set(key, result ?? null);
  }
  return result ?? null;
}

export async function loadAlbumTracks(): Promise<AlbumTracksMap> {
  const gen = syncCacheGeneration();
  if (albumTracksCache) return albumTracksCache;
  if (albumTracksInflight) return albumTracksInflight;

  const inflight = runDeviceQuery<AlbumTracksMap>('spotify', 'albumTracks', {})
    .then((json) => {
      if (DeviceClient.generation() === gen) {
        albumTracksCache = json;
      }
      return json;
    })
    .catch((err) => {
      if (albumTracksInflight === inflight) albumTracksInflight = null;
      throw err;
    });
  albumTracksInflight = inflight;
  return inflight;
}

export async function loadAlbumTrackEntry(id: string): Promise<AlbumCacheEntry | null> {
  const gen = syncCacheGeneration();
  const key = id.trim();
  if (!key) return null;
  if (albumTracksCache) return albumTracksCache[key] ?? null;
  if (albumTracksByKey.has(key)) return albumTracksByKey.get(key) ?? null;
  const result = await runDeviceQuery<AlbumCacheEntry | null>('spotify', 'albumTracks', { id: key });
  if (DeviceClient.generation() === gen) {
    albumTracksByKey.set(key, result ?? null);
  }
  return result ?? null;
}

export async function preload(): Promise<void> {
  // 用户状态在 device server 上：同步 store 与本页的会话。动态 import 避免 state → loader 成环。
  const { useSpotifyStore } = await import('../state');
  await Promise.all([useSpotifyStore.ensureSynced(), loadCategories(), loadPlaylistTracks()]);
}
