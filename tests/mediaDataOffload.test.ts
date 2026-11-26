import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ALIPAY_CONFIG } from '../apps/Alipay/data';
import {
  AVATAR_SOURCES,
  SUBREDDIT_ICON_SOURCES,
  getUserAvatar,
  pickCommunityAvatar,
} from '../apps/Reddit/data/catalog';
import { createRedditModule } from '../apps/Reddit/device';
import {
  WEATHER_BACKGROUND_WMR_BASE_URL,
  WEATHER_BACKGROUND_WMR_PREVIEW_URL,
  resolveWeatherBackgroundAssetUrl,
} from '../apps/Weather/wmr/weatherBackgroundBundle';
import { WECHAT_READING_CONFIG } from '../apps/WechatReading/data';
import { getBookUrl } from '../apps/WechatReading/utils/bookLoader';
import { currentUser as xCurrentUser, trends as xTrends } from '../apps/X/data';
import { DeviceServer } from '../device/engine';
import { resolveCdnUrlWithBase } from '../os/utils/cdn';

const ROOT = join(__dirname, '..');
const DATA_DIR = join(ROOT, 'mobilegym-data');
const HAS_DATA = existsSync(DATA_DIR);

function expectCdnFileExists(cdnUrl: string) {
  expect(cdnUrl.startsWith('/cdn/')).toBe(true);
  if (!HAS_DATA) return;
  const rel = decodeURIComponent(cdnUrl.slice('/cdn/'.length));
  const full = join(DATA_DIR, rel);
  expect(existsSync(full), `Missing CDN file for ${cdnUrl} -> ${full}`).toBe(true);
  expect(statSync(full).size, `Empty CDN file for ${cdnUrl}`).toBeGreaterThan(0);
}

describe('heavy static asset offload to mobilegym-data', () => {
  it('removes heavy static directories/files from the Git tree', () => {
    expect(existsSync(join(ROOT, 'apps/Weather/wmr/weather-app-bg'))).toBe(false);
    expect(existsSync(join(ROOT, 'apps/WechatReading/assets/books'))).toBe(false);
    expect(existsSync(join(ROOT, 'apps/Reddit/assets/avatars'))).toBe(false);
    expect(existsSync(join(ROOT, 'apps/Reddit/assets/subreddit_icons'))).toBe(false);
    expect(existsSync(join(ROOT, 'public/ime/pinyin_dict.json'))).toBe(false);
  });

  it('resolves Weather WMR background assets through CDN', () => {
    expect(WEATHER_BACKGROUND_WMR_BASE_URL).toBe('/cdn/weather/weather-app-bg/');
    expect(WEATHER_BACKGROUND_WMR_PREVIEW_URL).toBe('/cdn/weather/weather-app-bg/preview/widget_4x2.png');
    expect(resolveWeatherBackgroundAssetUrl('assets/bg.png')).toBe('/cdn/weather/weather-app-bg/assets/bg.png');
    expect(resolveWeatherBackgroundAssetUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(resolveWeatherBackgroundAssetUrl('/abs/a.png')).toBe('/abs/a.png');

    expectCdnFileExists(WEATHER_BACKGROUND_WMR_PREVIEW_URL);
    expectCdnFileExists('/cdn/weather/weather-app-bg/manifest.xml');
    expectCdnFileExists('/cdn/weather/weather-app-bg/strings/strings.xml');
    expectCdnFileExists('/cdn/weather/weather-app-bg/strings/strings_zh_CN.xml');
    expectCdnFileExists('/cdn/weather/weather-app-bg/strings/strings_en_US.xml');
  });

  it('resolves WechatReading book text files through CDN and blocks path traversal', () => {
    expect(getBookUrl('../secret.txt')).toBeUndefined();
    expect(getBookUrl('nested/book.txt')).toBeUndefined();
    expect(getBookUrl('')).toBeUndefined();

    const bookSources = (WECHAT_READING_CONFIG.store as Array<{ contentSource?: string }>)
      .map((b) => b.contentSource)
      .filter((s): s is string => Boolean(s));
    expect(bookSources.length).toBeGreaterThan(0);

    for (const filename of bookSources) {
      const url = getBookUrl(filename);
      expect(url).toBeDefined();
      expectCdnFileExists(url!);
    }

    if (HAS_DATA) {
      for (const file of ['人类简史.txt', '国富论.txt', '忏悔录.txt', '理想国.txt', '红楼梦.txt', '苏菲的世界.txt']) {
        expectCdnFileExists(getBookUrl(file)!);
      }
    }
  });

  it('resolves Reddit avatars & subreddit icons through CDN and validates importState', () => {
    expect(AVATAR_SOURCES.length).toBeGreaterThan(0);
    expect(Object.keys(SUBREDDIT_ICON_SOURCES).length).toBeGreaterThan(0);

    for (const url of AVATAR_SOURCES) {
      expect(url).toMatch(/^\/cdn\/reddit\/avatars\//);
      expectCdnFileExists(url);
    }
    for (const url of Object.values(SUBREDDIT_ICON_SOURCES)) {
      expect(url).toMatch(/^\/cdn\/reddit\/subreddit_icons\//);
      expectCdnFileExists(url);
    }
    expect(getUserAvatar('alice')).toMatch(/^\/cdn\/reddit\/avatars\//);
    expect(pickCommunityAvatar('r/news')).toMatch(/^\/cdn\/reddit\/avatars\//);

    const server = new DeviceServer(ROOT);
    server.register(createRedditModule({
      appAssetsBase: '/sim/@app-assets/',
      cdnBase: 'https://cdn.example.com',
    }));

    // Rejects non-object and unknown keys with HTTP 400 DeviceError.
    for (const bad of [null, [], 'invalid', 123, { unexpected: true }, { user: {}, extraKey: 1 }]) {
      expect(() => server.importState(server.createSession(), 'reddit', bad))
        .toThrowError(expect.objectContaining({ status: 400 }));
    }

    const session = server.createSession();
    server.importState(session, 'reddit', {
      user: {
        username: 'tester',
        isOnline: true,
        postIds: [],
        commentIds: [],
        savedPostIds: [],
        joinedCommunityIds: [],
        postVotes: {},
        commentVotes: {},
      },
      posts: {},
      comments: {},
      chatThreads: {},
      chatReplies: {},
      settings: {},
      createDraft: { selectedCommunity: null, selectedFlairs: [] },
    });
    const afterImport = server.exportState(session, 'reddit') as Record<string, unknown>;
    expect('createDraft' in afterImport).toBe(false);

    const feed = server.runQuery(session, 'reddit', 'feedPage', { offset: 0, limit: 5 }) as {
      posts: Array<{ authorAvatar?: string; subredditIcon?: string }>;
    };
    expect(feed.posts.length).toBeGreaterThan(0);
    for (const post of feed.posts) {
      if (post.authorAvatar) {
        expect(post.authorAvatar.startsWith('https://cdn.example.com/reddit/avatars/')).toBe(true);
      }
      if (post.subredditIcon) {
        expect(post.subredditIcon.startsWith('https://cdn.example.com/reddit/')).toBe(true);
      }
    }

    server.runCommand(
      session,
      'reddit',
      'saveProfile',
      [{ username: 'renamed_user', bio: 'hi', bannerImage: '', avatarImage: '' }],
      { now: 1_700_000_000_000 },
    );
    const exported = server.exportState(session, 'reddit') as { user: { avatar?: string } };
    expect(exported.user.avatar?.startsWith('https://cdn.example.com/reddit/avatars/')).toBe(true);
  });

  it('loads IME pinyin dictionary from CDN and points build script to mobilegym-data/ime/', () => {
    const loaderSrc = readFileSync(join(ROOT, 'os/keyboard/pinyinLargeDict.ts'), 'utf8');
    expect(loaderSrc).toContain("cdn('/ime/pinyin_dict.json')");
    expect(loaderSrc).not.toContain('BASE_URL}ime/pinyin_dict.json');

    const buildSrc = readFileSync(join(ROOT, 'scripts/ime/build_pinyin_dict.mjs'), 'utf8');
    expect(buildSrc).toContain('mobilegym-data/ime/pinyin_dict.json');

    expectCdnFileExists('/cdn/ime/pinyin_dict.json');
  });

  it('compresses public/sdcard camera JPEG in place while keeping valid JPEG bytes', () => {
    const photoPath = join(ROOT, 'public/sdcard/DCIM/Camera/IMG_20260320_yiheyuan_wanshoushan.jpg');
    expect(existsSync(photoPath)).toBe(true);
    const buf = readFileSync(photoPath);
    // JPEG SOI marker (FF D8 FF)
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xd8);
    expect(buf[2]).toBe(0xff);
    expect(buf.length).toBeGreaterThan(50 * 1024);
    expect(buf.length).toBeLessThanOrEqual(400 * 1024);
  });
});

describe('offline mirroring of Unsplash/Dicebear/twimg assets', () => {
  const checkedFiles = [
    'apps/Alipay/data/defaults.json',
    'apps/X/data/defaults.json',
    'apps/X/pages/SearchPage.tsx',
    'apps/X/pages/PostActivityPage.tsx',
    'apps/X/pages/PostDetailsPage.tsx',
    'apps/WechatReading/data/defaults.json',
    'apps/WechatReading/pages/UserProfilePage.tsx',
    'apps/WechatReading/pages/BookDetailPage.tsx',
    'apps/RedBook/pages/EditProfilePage.tsx',
    'apps/RedBook/pages/EditProfileImagePage.tsx',
    'apps/Map/components/explore/ExplorePulseSheet.tsx',
  ];

  it('leaves zero unsplash.com, dicebear.com, or pbs.twimg.com URLs in migrated files', () => {
    for (const rel of checkedFiles) {
      const content = readFileSync(join(ROOT, rel), 'utf8');
      expect(content, `${rel} still contains unsplash.com`).not.toMatch(/unsplash\.com/i);
      expect(content, `${rel} still contains dicebear.com`).not.toMatch(/dicebear\.com/i);
      expect(content, `${rel} still contains pbs.twimg.com`).not.toMatch(/pbs\.twimg\.com/i);
    }
  });

  it('resolves every mirrored CDN asset to a real file in mobilegym-data/ and respects custom CDN base', () => {
    const urls = new Set<string>();

    // Alipay defaults
    for (const r of ALIPAY_CONFIG.transferRecords) {
      if (r.counterpartyAvatar) urls.add(r.counterpartyAvatar);
    }
    for (const c of ALIPAY_CONFIG.contacts) {
      if (c.avatar) urls.add(c.avatar);
    }
    for (const conv of ALIPAY_CONFIG.conversations as Array<{ avatar?: string }>) {
      if (conv.avatar) urls.add(conv.avatar);
    }

    // WechatReading defaults + page fallbacks
    for (const u of WECHAT_READING_CONFIG.users as Array<{ avatar?: string }>) {
      if (u.avatar) urls.add(u.avatar);
    }
    urls.add('/cdn/wechat_reading/avatars/avatar-fallback.svg');
    urls.add('/cdn/wechat_reading/avatars/avatar-smile.svg');

    // X defaults + page mock avatars
    if (xCurrentUser?.avatar) urls.add(xCurrentUser.avatar);
    for (const t of xTrends) {
      if (t?.image) urls.add(t.image);
    }
    for (const seed of ['ishq', 'rishi', 'kira', 'sherri', 'sankichi', 'playerone', 'quote1', 'quote2', 'john', 'doge']) {
      urls.add(`/cdn/x/static/avatar-${seed}.svg`);
    }

    // RedBook + Map
    urls.add('/cdn/redbook/profile/default-cover.jpg');
    urls.add('/cdn/map/explore/hotel-placeholder.jpg');

    expect(urls.size).toBe(32);
    for (const url of urls) {
      expectCdnFileExists(url);
      expect(resolveCdnUrlWithBase(url, 'https://cdn.mobilegym.dev')).toBe(
        `https://cdn.mobilegym.dev/${url.slice('/cdn/'.length)}`,
      );
    }
  });
});

describe('Weather useWeatherEntries error/retry propagation', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../os/device/deviceStore');
  });

  it('surfaces error and retry from useDeviceQuery cleanly', async () => {
    const boom = new Error('device query unavailable');
    const retrySpy = vi.fn();

    vi.resetModules();
    vi.doMock('../os/device/deviceStore', async () => {
      const actual = await vi.importActual<typeof import('../os/device/deviceStore')>('../os/device/deviceStore');
      return {
        ...actual,
        useDeviceQuery: () => ({
          data: undefined,
          loading: false,
          error: boom,
          retry: retrySpy,
        }),
      };
    });

    const { useWeatherEntries } = await import('../apps/Weather/data/loader');
    let captured: ReturnType<typeof useWeatherEntries> | undefined;
    const Probe = () => {
      captured = useWeatherEntries();
      return null;
    };
    renderToStaticMarkup(React.createElement(Probe));

    expect(captured?.loading).toBe(false);
    expect(captured?.data).toBeUndefined();
    expect(captured?.error).toBe(boom);
    captured?.retry();
    expect(retrySpy).toHaveBeenCalledTimes(1);
  });
});

describe('scripts/dev/package_data.sh whitelist', () => {
  it('whitelists all offloaded/mirrored mobilegym-data paths and they exist on disk', () => {
    const script = readFileSync(join(ROOT, 'scripts/dev/package_data.sh'), 'utf8');
    const required = [
      'mobilegym-data/alipay',
      'mobilegym-data/ime',
      'mobilegym-data/map/cache',
      'mobilegym-data/map/explore',
      'mobilegym-data/map/vector',
      'mobilegym-data/redbook',
      'mobilegym-data/reddit',
      'mobilegym-data/weather',
      'mobilegym-data/wechat_reading',
      'mobilegym-data/x',
    ];
    for (const item of required) {
      expect(script, `package_data.sh missing ${item}`).toContain(`"${item}"`);
      if (HAS_DATA) {
        const rel = item.slice('mobilegym-data/'.length);
        expect(existsSync(join(DATA_DIR, rel)), `Missing ${item} on disk`).toBe(true);
      }
    }
  });
});
