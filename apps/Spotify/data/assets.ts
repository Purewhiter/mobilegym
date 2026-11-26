import { CDN_ROOT, resolveCdnUrlWithBase } from '../../../os/utils/cdn';

const ASSET_EXT_RE = /\.(jpe?g|png|webp|gif|svg|avif)(\?.*)?$/i;

export function createSpotifyAssetResolver(cdnBase: string) {
  const resolveUrl = (raw: unknown): unknown => {
    if (typeof raw !== 'string' || !raw) return raw;
    if (/^(https?:\/\/|data:|blob:)/.test(raw)) return raw;
    if (raw.startsWith('/spotify-assets/')) {
      return resolveCdnUrlWithBase(raw.slice('/spotify-assets/'.length), cdnBase, 'spotify/images');
    }
    if (raw.startsWith('/cdn/')) return resolveCdnUrlWithBase(raw, cdnBase);
    if (raw.startsWith('./images/') || raw.startsWith('images/')) {
      return resolveCdnUrlWithBase(raw, cdnBase, 'spotify');
    }
    if (raw.startsWith('/')) return raw;
    if (!ASSET_EXT_RE.test(raw)) return raw;
    return resolveCdnUrlWithBase(raw, cdnBase, 'spotify');
  };

  const resolveDeep = <T>(value: T): T => {
    const resolved = resolveUrl(value);
    if (resolved !== value) return resolved as T;

    if (Array.isArray(value)) {
      return value.map(item => resolveDeep(item)) as T;
    }

    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        out[key] = resolveDeep(child);
      }
      return out as T;
    }

    return value;
  };

  return { resolveUrl, resolveDeep };
}

const defaultResolver = createSpotifyAssetResolver(CDN_ROOT);

export const resolveSpotifyAssetUrl = defaultResolver.resolveUrl;
export const resolveSpotifyAssetsDeep = defaultResolver.resolveDeep;
