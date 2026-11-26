import { useCallback, useEffect, useMemo } from 'react';
import {
  buildDefaultLauncherLayout,
  normalizeLauncherLayout,
  reconcileLauncherLayoutWithRegistry,
} from './layout';
import { loadLauncherLayout, resetLauncherLayout, saveLauncherLayout, useLauncherStore } from './storage';
import { LAUNCHER_LAYOUT_VERSION, type LauncherLayout, type LauncherWallpaper } from './types';
import { APP_REGISTRY } from '../data/appRegistry';

type LayoutUpdater = LauncherLayout | ((prev: LauncherLayout) => LauncherLayout);

/**
 * Launcher layout state backed by the OS device-session store (`os_launcher`).
 * - Renders synchronously with defaults until session hydration adopts saved state
 * - Persists updates asynchronously to the active DeviceServer session
 */
export function useLauncherLayout() {
  const storedLayout = useLauncherStore((state) => state.layout);

  const layout = useMemo<LauncherLayout>(() => {
    if (!storedLayout || storedLayout.version !== LAUNCHER_LAYOUT_VERSION) {
      return buildDefaultLauncherLayout(APP_REGISTRY);
    }
    const normalized = normalizeLauncherLayout(storedLayout, APP_REGISTRY);
    return reconcileLauncherLayoutWithRegistry(normalized, APP_REGISTRY);
  }, [storedLayout]);

  useEffect(() => {
    if (!storedLayout || storedLayout.version !== LAUNCHER_LAYOUT_VERSION) {
      saveLauncherLayout(layout);
    }
  }, [storedLayout, layout]);

  const setLayout = useCallback((updater: LayoutUpdater) => {
    const prev = loadLauncherLayout(APP_REGISTRY);
    const next = typeof updater === 'function' ? (updater as (current: LauncherLayout) => LauncherLayout)(prev) : updater;
    const normalized = normalizeLauncherLayout(next, APP_REGISTRY);
    const reconciled = reconcileLauncherLayoutWithRegistry(normalized, APP_REGISTRY);
    saveLauncherLayout(reconciled);
  }, []);

  const reset = useCallback(() => {
    resetLauncherLayout(APP_REGISTRY);
  }, []);

  const setWallpaper = useCallback((wallpaper: LauncherWallpaper) => {
    setLayout((prev) => ({ ...prev, wallpaper }));
  }, [setLayout]);

  return {
    layout,
    setLayout,
    reset,
    setWallpaper,
  };
}
