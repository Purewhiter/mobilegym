/**
 * Weather data entry for the OS `waitForData` hook and device queries.
 *
 * Preloads the session state and resolved city weather entries so pages mount
 * with server-materialized weather data ready on the first render.
 */
import { useMemo } from 'react';
import { prefetchDeviceQuery, useDeviceQuery } from '../../../os/device/deviceStore';
import type { ResolvedWeatherEntry } from '../device';
import { useWeatherStore } from '../state';

const EMPTY_ARGS: Record<string, unknown> = {};

export function useWeatherEntries() {
  const query = useDeviceQuery<Record<string, ResolvedWeatherEntry>>('weather', 'entries', EMPTY_ARGS, true);
  const locatedCoords = useWeatherStore(state => state.bundlesByCityId.located?.lonLat);
  const data = useMemo(() => {
    if (!locatedCoords || !query.data?.located || query.data.located.lonLat === locatedCoords) return query.data;
    // Moving the simulated device supersedes the previous location while the query refreshes.
    const { located: _previous, ...cities } = query.data;
    return cities;
  }, [locatedCoords, query.data]);
  return { ...query, data };
}

export async function preload(): Promise<void> {
  await useWeatherStore.ensureSynced();
  await prefetchDeviceQuery('weather', 'entries', EMPTY_ARGS);
}
