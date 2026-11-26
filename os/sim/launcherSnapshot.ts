/**
 * Launcher summary for `__SIM__.getState().os.launcher`: the device-session
 * launcher layout (screens, hotseat, folders, widgets) reduced to what judges read.
 * Summarization is cached on the layout object reference, since the layout rarely changes.
 */

import { getStoredLauncherLayout } from '../launcher/storage';
import type { LauncherLayout } from '../launcher/types';

/** Summary of a parsed launcher layout object. */
export function summarizeLauncherLayout(parsed: any): any {
  if (!parsed || typeof parsed !== 'object') return null;
  const items = parsed?.items ?? {};
  const hotseat = Array.isArray(parsed?.hotseat) ? parsed.hotseat : [];
  const folders = parsed?.folders ?? {};
  const screens = Array.isArray(parsed?.screens) ? parsed.screens : [];
  const summarizeItem = (item: any, slot: any) => {
    if (item?.kind === 'app') return { slot, kind: 'app', appId: item.appId };
    if (item?.kind === 'folder') return { slot, kind: 'folder', folderId: item.folderId };
    if (item?.kind === 'widget') {
      const summary: any = { slot, kind: 'widget', widgetType: item.widgetType };
      if (item.widgetType === 'wmr') {
        summary.widgetId = item.widgetId;
        summary.variant = item.variant;
        summary.previewUrl = item.previewUrl;
        if (item.xmlBaseUrl) summary.xmlBaseUrl = item.xmlBaseUrl;
      }
      return summary;
    }
    return { slot, kind: 'unknown' };
  };
  return {
    version: parsed?.version,
    grid: parsed?.grid,
    wallpaper: parsed?.wallpaper,
    screensCount: screens.length,
    screens: screens.map((s: any) => ({
      id: s?.id,
      items: (Array.isArray(s?.placements) ? s.placements : [])
        .slice()
        .sort((a: any, b: any) => ((a?.cellY ?? 0) - (b?.cellY ?? 0)) || ((a?.cellX ?? 0) - (b?.cellX ?? 0)))
        .map((p: any) => {
          const item = items?.[p?.itemId];
          const slot = { cellX: p?.cellX, cellY: p?.cellY };
          return summarizeItem(item, slot);
        }),
    })),
    hiddenApps: Array.isArray(parsed?.hiddenApps) ? parsed.hiddenApps : [],
    hotseat: hotseat
      .slice()
      .sort((a: any, b: any) => (a?.cellX ?? 0) - (b?.cellX ?? 0))
      .map((p: any) => {
        const item = items?.[p?.itemId];
        return summarizeItem(item, p?.cellX);
      }),
    folders: Object.values(folders).map((f: any) => ({
      id: f?.id,
      name: f?.name,
      size: Array.isArray(f?.items) ? f.items.length : 0,
      items: Array.isArray(f?.items) ? f.items : [],
    })),
  };
}

/** Summary of a raw JSON-serialized launcher layout; `null` for malformed JSON. */
export function summarizeLauncherRaw(raw: string): any {
  try {
    return summarizeLauncherLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

let cacheLayout: LauncherLayout | null | undefined = undefined;
let cacheParsed: any = null;

/** The current launcher summary, read directly from the OS launcher store. */
export function readLauncherSummary(): any {
  const layout = getStoredLauncherLayout();
  if (!layout) {
    if (cacheLayout !== null) {
      cacheLayout = null;
      cacheParsed = null;
    }
    return null;
  }
  if (layout !== cacheLayout) {
    cacheParsed = summarizeLauncherLayout(layout);
    cacheLayout = layout;
  }
  return cacheParsed;
}
