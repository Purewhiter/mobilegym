import { createDeviceAppStore } from '../../os/device/deviceStore';
import * as TimeService from '../../os/TimeService';
import { getDefaultWeatherState, type WeatherState } from './utils/weatherStore';

// Weather's offline snapshot (`data/weatherBundles.json`) lives on the device
// server (`apps/Weather/device/index.ts`) and is materialized once against the
// session's `clock`, with per-session `bundlesByCityId` overrides layered on top.
export const useWeatherStore = createDeviceAppStore<WeatherState, Record<never, never>>(
  'weather',
  getDefaultWeatherState(),
  { localKeys: [], syncSetState: true, resetState: () => getDefaultWeatherState(TimeService.now()) },
  () => ({}),
);
