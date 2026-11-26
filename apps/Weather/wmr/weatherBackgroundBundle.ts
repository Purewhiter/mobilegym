import { cdn } from '../../../os/utils/cdn';

const WEATHER_BG_CDN_PREFIX = 'weather/weather-app-bg';

export const WEATHER_BACKGROUND_WMR_BASE_URL = `${cdn(WEATHER_BG_CDN_PREFIX)}/`;

export function resolveWeatherBackgroundAssetUrl(src: string): string {
  if (!src) return src;
  if (/^(?:[a-z]+:|\/)/i.test(src)) return src;
  return cdn(`${WEATHER_BG_CDN_PREFIX}/${src.replace(/^\/+/, '')}`);
}

export const WEATHER_BACKGROUND_WMR_PREVIEW_URL = cdn(`${WEATHER_BG_CDN_PREFIX}/preview/widget_4x2.png`);
