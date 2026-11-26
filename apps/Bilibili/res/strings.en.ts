import type { StringKey } from './strings';

export const stringsEn: Partial<Record<StringKey, string>> = {
  // Home tabs
  tab_live: 'Live',
  tab_recommended: 'For You',
  tab_hot: 'Trending',
  tab_anime: 'Anime',
  tab_film_tv: 'Films & TV',
  tab_new_year: 'New Year',

  // Shop items
  shop_figure: 'Figures & Statues',
  shop_blind_box: 'Blind Box',
  shop_event_show: 'Events & Shows',
  shop_all_categories: 'Categories',

  // Data loading states
  load_failed: 'Failed to load. Please try again.',
  retry: 'Retry',
};
