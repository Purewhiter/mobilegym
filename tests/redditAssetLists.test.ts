import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import lists from '../apps/Reddit/data/assetLists.json';

const DATA_REDDIT_DIR = join(__dirname, '..', 'mobilegym-data', 'reddit');

// The page and the device server both pick avatars and community icons by
// index into these lists, so they must match what is hosted in mobilegym-data/reddit/.
const files = (dir: string, prefix = '') =>
  readdirSync(join(DATA_REDDIT_DIR, dir))
    .filter((f) => /\.(png|jpe?g)$/i.test(f) && f.startsWith(prefix))
    .sort();

describe('Reddit asset lists', () => {
  it('contains sorted non-empty avatar and subreddit icon lists', () => {
    expect(lists.avatars.length).toBeGreaterThan(0);
    expect(lists.subredditIcons.length).toBeGreaterThan(0);
    expect([...lists.avatars].sort()).toEqual(lists.avatars);
    expect([...lists.subredditIcons].sort()).toEqual(lists.subredditIcons);
  });

  it('matches the offloaded avatar and subreddit icon files when mobilegym-data is present', () => {
    if (!existsSync(join(DATA_REDDIT_DIR, 'avatars'))) return;
    expect(lists.avatars).toEqual(files('avatars'));
    expect(lists.subredditIcons).toEqual(files('subreddit_icons', 'subreddit_'));
  });
});
