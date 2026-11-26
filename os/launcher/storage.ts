import { APP_REGISTRY } from '../data/appRegistry';
import type { AppManifest } from '../types/manifest';
import { createOsStore } from '../createOsStore';
import {
  buildDefaultLauncherLayout,
  normalizeLauncherLayout,
  reconcileLauncherLayoutWithRegistry,
} from './layout';
import {
  LAUNCHER_LAYOUT_VERSION,
  type LauncherLayout,
} from './types';

interface LauncherStoreState {
  layout: LauncherLayout | null;
}

export const useLauncherStore = createOsStore<LauncherStoreState>(
  'launcher',
  { layout: null },
  {
    persistName: 'os_launcher',
    registerToServiceRegistry: false,
    useImmer: false,
    validate: (raw) => {
      if (!raw || typeof raw !== 'object') return { layout: null };
      const parsed = raw as Record<string, any>;
      const candidate = 'layout' in parsed ? parsed.layout : parsed;
      if (!candidate || typeof candidate !== 'object' || candidate.version !== LAUNCHER_LAYOUT_VERSION) {
        return { layout: null };
      }
      return { layout: candidate as LauncherLayout };
    },
  },
);

export function getStoredLauncherLayout(): LauncherLayout | null {
  return useLauncherStore.getState().layout;
}

export function loadLauncherLayout(appRegistry: AppManifest[] = APP_REGISTRY): LauncherLayout {
  const stored = useLauncherStore.getState().layout;
  if (!stored || stored.version !== LAUNCHER_LAYOUT_VERSION) {
    const layout = buildDefaultLauncherLayout(appRegistry);
    saveLauncherLayout(layout);
    return layout;
  }

  // Normalize + reconcile against current registry (for forward compatibility).
  const normalized = normalizeLauncherLayout(stored, appRegistry);
  const reconciled = reconcileLauncherLayoutWithRegistry(normalized, appRegistry);
  if (JSON.stringify(reconciled) !== JSON.stringify(stored)) {
    saveLauncherLayout(reconciled);
  }
  return reconciled;
}

export function saveLauncherLayout(layout: LauncherLayout): void {
  useLauncherStore.setState({ layout: structuredClone(layout) }, true);
}

export function clearLauncherLayout(): void {
  useLauncherStore.setState({ layout: null }, true);
}

export function resetLauncherLayout(appRegistry: AppManifest[] = APP_REGISTRY): LauncherLayout {
  const layout = buildDefaultLauncherLayout(appRegistry);
  saveLauncherLayout(layout);
  return layout;
}
