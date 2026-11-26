// Global App State Registry
// Apps register Zustand stores via createDeviceAppStore.
// State is read directly from the app store registry.

import type { AppId } from './types';
import { getAllStoreStates } from './appStoreRegistry';

/**
 * Read all registered app states from the app store registry.
 */
export const getAllAppStates = (): Partial<Record<AppId, any>> => {
  const states: Partial<Record<AppId, any>> = {};
  const storeStates = getAllStoreStates();
  for (const [appId, state] of Object.entries(storeStates)) {
    states[appId as AppId] = state;
  }
  return states;
};
