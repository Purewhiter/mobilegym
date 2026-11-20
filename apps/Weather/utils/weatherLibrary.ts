/**
 * Weather catalog client facade.
 *
 * All offline weather data lives on the device server (`apps/Weather/device/index.ts`),
 * materialized once against the session's simulated clock with per-session
 * `bundlesByCityId` overrides layered on top. Online QWeather fallback runs only
 * when coordinates are absent from both session state and server catalog.
 */
import type {
  AirQualityForecastDay,
  WeatherBundle,
  WeatherDaily,
  WeatherLibraryEntry,
} from '../types';
import type { ResolvedWeatherEntry } from '../device';
import { DeviceClient } from '../../../os/device/DeviceClient';
import { ensureDeviceSynced } from '../../../os/device/deviceStore';
import { useWeatherStore } from '../state';

export async function findLibraryEntry(
  lonLat: string,
  cityId?: string,
): Promise<ResolvedWeatherEntry | null> {
  await ensureDeviceSynced('weather');
  return DeviceClient.query<ResolvedWeatherEntry | null>(
    'weather',
    'entry',
    { lonLat, cityId },
  );
}

export async function findLibraryBundle(
  lonLat: string,
  cityId?: string,
): Promise<WeatherBundle | null> {
  const entry = await findLibraryEntry(lonLat, cityId);
  return entry?.bundle ?? null;
}

export async function findLibraryHistorical(
  lonLat: string,
  cityId?: string,
): Promise<WeatherDaily | null> {
  await ensureDeviceSynced('weather');
  return DeviceClient.query<WeatherDaily | null>(
    'weather',
    'historical',
    { lonLat, cityId },
  );
}

export async function findLibraryAirForecast(
  lonLat: string,
  cityId?: string,
): Promise<AirQualityForecastDay[] | null> {
  await ensureDeviceSynced('weather');
  return DeviceClient.query<AirQualityForecastDay[] | null>(
    'weather',
    'airForecast',
    { lonLat, cityId },
  );
}

export async function findLibraryLocationName(
  lonLat: string,
  cityId?: string,
): Promise<string | null> {
  await ensureDeviceSynced('weather');
  return DeviceClient.query<string | null>(
    'weather',
    'locationName',
    { lonLat, cityId },
  );
}

export function saveForecastDetails(
  lonLat: string,
  details: Pick<WeatherLibraryEntry, 'historicalYesterday' | 'airQualityForecast'>,
  cityId = 'located',
): void {
  useWeatherStore.setState(prev => {
    const entry = prev.bundlesByCityId[cityId];
    if (!entry || entry.lonLat !== lonLat) return prev;
    return {
      ...prev,
      bundlesByCityId: { ...prev.bundlesByCityId, [cityId]: { ...entry, ...details } },
    };
  }, true);
}
