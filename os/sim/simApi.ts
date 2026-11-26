/**
 * `window.__SIM__`: the simulator control API bench_env drives (state snapshot
 * and injection, reset, data loading, idle waits, seeding).
 */

import { getStateSetter, getStore } from '../appStoreRegistry';
import { ensureOsStoresSynced } from '../createOsStore';
import { exportFileSystemSnapshot, type FileSystemSnapshot } from '../FileSystemService';
import { idleState, waitForIdle } from '../idle';
import { deviceQueryFailures, ensureDeviceSynced, waitForStateCommit } from '../device/deviceStore';
import { getTimeConfig, now, formatTime, formatDate, getDayOfWeek } from '../TimeService';
import * as RandomService from '../RandomService';
import { getLocationConfig, getSimulatedCoords } from '../LocationService';
import { dataLoaderByAppId } from '../data/appRegistry';
import { ClipboardService } from '../ClipboardService';
import { NotificationService } from '../NotificationService';
import { SystemShadeService } from '../SystemShadeService';
import localeApi from '../locale';
import { osT } from '../i18n';
import { readLauncherSummary } from './launcherSnapshot';
import { resetStateCore } from './simResetCore';
import { deriveRunningApps, getActiveAppId } from '../taskUtils';
import PackageManagerService from '../PackageManagerService';
import { TaskManager } from '../TaskManager';
import {
  applyOsStatePatchWithRollback,
  buildSimState,
  type OsPatchHandle,
} from '../simState';
import { runAppDataLoaderModule } from '../appDataLoaderReady';
import { getRouteTable, matchRoute } from '../navigation/routeTables';
import { ensureProvidersSynced } from '../providers/providerStore';

export function buildSimApi(): NonNullable<Window['__SIM__']> {
  const api: NonNullable<Window['__SIM__']> = {
      /** Clear all state WITHOUT reloading. Use with Playwright page.reload(). */
      resetState: resetStateCore,
      /** Clear all state AND reload (legacy). */
      reset: async () => {
        await resetStateCore();
        window.location.reload();
      },
      warmUpAllApps: () => {
        const allApps = PackageManagerService.getInstalledPackages();
        for (const app of allApps) {
          TaskManager.launchApp(app.id);
        }
        TaskManager.goHome();
      },
      preloadAllAppStores: async () => { /* no-op: eager loaded */ },
      /** 定向预加载指定 app 的 state.ts — no-op: eager loaded */
      preloadAppStores: async (_appIds: string[]) => { /* no-op: eager loaded */ },
      /** Resolve once the screen has caught up with the last input (see os/idle.ts). */
      waitForIdle,
      waitForStateCommit,
      /** Data the page went without in this episode: failed queries, apps launched before shared data arrived (they fail `waitForStateCommit`). */
      deviceQueryFailures,
      getRouteTable,
      matchRoute,
      /** Seed every RandomService draw of this episode (os/RandomService.ts). */
      setRandomSeed: (seed: number) => RandomService.setSeed(seed),
      getRandomSeed: () => RandomService.getSeed(),
      idleState,
      // No list = every app; an empty list = none (home-screen tasks).
      waitForData: async (appIds?: string[]) => {
        const all = !appIds;
        const has = (id: string) => all || appIds!.includes(id);
  
        const loadApp = async (importFn: () => Promise<any>) => {
          const mod = await importFn();
          await runAppDataLoaderModule(mod);
        };
  
        // OS session stores and shared content providers (contacts / SMS / media) belong to the phone: every task waits for them.
        await Promise.all([ensureOsStoresSynced(), ensureProvidersSynced()]);

        const entries: { appId: string; importFn: () => Promise<any> }[] = [];
        for (const [appId, importFn] of dataLoaderByAppId) {
          if (!has(appId)) continue;
          entries.push({ appId, importFn });
        }
  
        const results = await Promise.allSettled(
          entries.map(e => loadApp(e.importFn)),
        );
  
        const failedEntries = results
          .map((r, i) => r.status === 'rejected' ? entries[i] : null)
          .filter((e): e is typeof entries[number] => e !== null);
  
        if (failedEntries.length > 0) {
          console.warn(
            `[waitForData] ${failedEntries.length} app(s) failed, retrying:`,
            failedEntries.map(e => e.appId).join(', '),
          );
          await new Promise(r => setTimeout(r, 300));
          const retryResults = await Promise.allSettled(
            failedEntries.map(e => loadApp(e.importFn)),
          );
          const stillFailed = retryResults
            .map((r, i) => r.status === 'rejected' ? `${failedEntries[i].appId}: ${r.reason}` : null)
            .filter(Boolean);
          if (stillFailed.length > 0) {
            throw new Error(`waitForData failed for: ${stillFailed.join('; ')}`);
          }
        }
      },
      getState: () => {
        const latestState = TaskManager.getState();
        const timeConfig = getTimeConfig();
        const time = {
          mode: timeConfig.mode,
          timestamp: now(),
          formatted: formatTime(),
          date: formatDate(),
          dayOfWeek: getDayOfWeek(),
        };
  
        const locationConfig = getLocationConfig();
        const coords = getSimulatedCoords();
        const location = {
          mode: locationConfig.mode,
          coords: coords ? {
            latitude: coords.latitude,
            longitude: coords.longitude,
            accuracy: coords.accuracy,
          } : null,
        };
  
        const installedApps = PackageManagerService.getInstalledPackages().map((app) => ({
          id: app.id,
          name: osT(app.displayName),
          type: app.type,
        }));
  
        const clipboardState = ClipboardService.getState();
        const clipboard = clipboardState.current ? {
          type: clipboardState.current.type,
          content: clipboardState.current.content,
          timestamp: clipboardState.current.timestamp,
          source: clipboardState.current.source,
        } : null;
  
        const launcher = readLauncherSummary();
  
        return buildSimState({
          tasks: latestState.tasks,
          activeTaskId: latestState.activeTaskId,
          isLauncherVisible: latestState.isLauncherVisible,
          isRecentsVisible: latestState.isRecentsVisible,
          runningApps: deriveRunningApps(latestState.tasks),
          activeAppId: getActiveAppId(latestState),
          locale: localeApi.getLocale(),
          time,
          location,
          installedApps,
          clipboard,
          notifications: NotificationService.getState(),
          shade: SystemShadeService.getState(),
          launcher,
        });
      },
      exportState: async () => {
        const snapshot = api.getState();
        const fileSystem = await exportFileSystemSnapshot();
        return {
          ...snapshot,
          os: {
            ...snapshot.os,
            fileSystem,
          },
        };
      },
      setState: (patch: { apps?: Record<string, any>; os?: Record<string, any> }, options?: { deep?: boolean; reload?: boolean }) => {
        const { deep = true, reload = false } = options || {};
  
        const ARRAY_MATCH_RE = /^(\w+)\[(\w+)=(.+)\]$/;
        const ARRAY_PUSH_RE = /^(\w+)\[\]$/;
  
        const deepMerge = (target: any, source: any): any => {
          if (source === undefined) return target;
          if (source === null) return null;
          if (typeof source !== 'object' || Array.isArray(source)) return source;
          if (typeof target !== 'object' || target === null || Array.isArray(target)) return source;
  
          const result = { ...target };
          for (const key of Object.keys(source)) {
            // arr[field=value] — update or delete matched array elements
            const matchM = key.match(ARRAY_MATCH_RE);
            if (matchM) {
              const [, arrKey, matchField, matchVal] = matchM;
              const arr = result[arrKey];
              if (Array.isArray(arr)) {
                const val = source[key];
                if (val === null || val === undefined) {
                  // DELETE: remove all matched elements
                  result[arrKey] = arr.filter(item =>
                    !(item && typeof item === 'object' && String(item[matchField]) === matchVal)
                  );
                } else {
                  // UPDATE: deepMerge into all matched elements
                  result[arrKey] = arr.map(item =>
                    item && typeof item === 'object' && String(item[matchField]) === matchVal
                      ? deepMerge(item, val)
                      : item
                  );
                }
              }
              continue;
            }
  
            // arr[] — append element(s)
            const pushM = key.match(ARRAY_PUSH_RE);
            if (pushM) {
              const arrKey = pushM[1];
              const existing = Array.isArray(result[arrKey]) ? result[arrKey] : [];
              const val = source[key];
              result[arrKey] = Array.isArray(val) ? [...existing, ...val] : [...existing, val];
              continue;
            }
  
            // Regular key — recursive deepMerge
            result[key] = deepMerge(target[key], source[key]);
          }
          return result;
        };
  
        const stripFunctions = (state: Record<string, any>): Record<string, any> => {
          const out: Record<string, any> = {};
          for (const [k, v] of Object.entries(state)) {
            if (typeof v !== 'function') out[k] = v;
          }
          return out;
        };

        // Every app with state registers its store at startup (OSContext imports all
        // state.ts eagerly), so a patch for an app without one has nowhere to go.
        // Refuse it before applying anything: silently dropping it would leave a
        // task's setup or criteria inversion unapplied.
        const appEntries: Array<[string, any]> = [];
        if (patch.apps && typeof patch.apps === 'object') {
          const unknown: string[] = [];
          for (const [appId, appPatch] of Object.entries(patch.apps)) {
            if (appPatch === undefined || appPatch === null) continue;
            if (!getStore(appId)) unknown.push(appId);
            else appEntries.push([appId, appPatch]);
          }
          if (unknown.length) {
            throw new Error(`[__SIM__.setState] no state store for app(s): ${unknown.join(', ')}`);
          }
        }

        const hasOs = Boolean(patch.os && typeof patch.os === 'object');
        const hasOsFileSystem = Boolean(hasOs && patch.os?.fileSystem && typeof patch.os.fileSystem === 'object');
        const providerNames = hasOs && patch.os?.providers && typeof patch.os.providers === 'object'
          ? Object.entries(patch.os.providers)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([name]) => name)
          : [];
        const hasOsSyncFields = hasOs && Object.entries(patch.os!).some(
          ([key, value]) => key !== 'providers' && key !== 'fileSystem' && value !== undefined && value !== null,
        );
        const osAsyncTargetCount = providerNames.length + (hasOsFileSystem ? 1 : 0);
        const multiTarget = appEntries.length > 1
          || (hasOs && appEntries.length >= 1)
          || osAsyncTargetCount > 1
          || (hasOsSyncFields && osAsyncTargetCount >= 1);

        const finishReload = async () => {
          if (reload) {
            await waitForStateCommit();
            window.location.reload();
          }
        };

        if (!multiTarget) {
          // Single-target fast path: a rejected device-backed patch already stays out of
          // the server and mirror without needing sibling rollback.
          const pending: Promise<void>[] = [];
          let osHandle: OsPatchHandle | null = null;
          if (hasOs) {
            osHandle = applyOsStatePatchWithRollback(patch.os!, { source: 'external' });
            pending.push(...osHandle.pending);
          }
          for (const [appId, appPatch] of appEntries) {
            const store = getStore(appId)!;
            const applyPatch = (currentData: Record<string, any>) =>
              deep ? deepMerge(currentData, appPatch) : { ...currentData, ...appPatch };
            const setter = getStateSetter(appId);
            if (setter) {
              const done = setter(applyPatch);
              if (done) pending.push(done);
              continue;
            }
            const currentData = stripFunctions(store.getState());
            if (deep) store.setState(applyPatch(currentData));
            else store.setState(appPatch as any);
          }
          return Promise.all(pending)
            .catch((err) => {
              osHandle?.rollbackSync();
              throw err;
            })
            .then(finishReload);
        }

        // Multi-target transactional path: sync all targeted device stores first so
        // pre-patch snapshots reflect the real session state; if any target rejects,
        // roll back OS state and every sibling that succeeded before rejecting.
        return (async () => {
          let prevFileSystem: FileSystemSnapshot | null = null;
          await Promise.all([
            ...providerNames.map((name) => ensureDeviceSynced(`provider_${name}`)),
            ...appEntries.map(([appId]) => ensureDeviceSynced(appId)),
            ...(hasOsFileSystem
              ? [exportFileSystemSnapshot().then((snap) => { prevFileSystem = snap; })]
              : []),
          ]);

          let osHandle: OsPatchHandle | null = null;
          const syncAppRollbacks: Array<() => void> = [];
          const asyncTasks: Array<{ promise: Promise<void>; rollback: () => Promise<void> }> = [];

          try {
            if (hasOs) {
              osHandle = applyOsStatePatchWithRollback(
                patch.os!,
                { source: 'external' },
                { prevFileSystem },
              );
              for (const task of osHandle.asyncTasks) {
                asyncTasks.push({ promise: task.promise, rollback: task.rollback });
              }
            }

            for (const [appId, appPatch] of appEntries) {
              const store = getStore(appId)!;
              const prevData = structuredClone(stripFunctions(store.getState()));
              const applyPatch = (currentData: Record<string, any>) =>
                deep ? deepMerge(currentData, appPatch) : { ...currentData, ...appPatch };
              const setter = getStateSetter(appId);
              if (setter) {
                const done = setter(applyPatch);
                if (done) {
                  asyncTasks.push({
                    promise: done,
                    rollback: async () => {
                      await setter((current) => {
                        const restored: Record<string, any> = structuredClone(prevData);
                        for (const key of Object.keys(current)) {
                          if (typeof current[key] !== 'function' && !(key in restored)) restored[key] = undefined;
                        }
                        return restored;
                      });
                    },
                  });
                }
                continue;
              }
              syncAppRollbacks.push(() => {
                store.setState(structuredClone(prevData));
              });
              if (deep) store.setState(applyPatch(prevData));
              else store.setState(appPatch as any);
            }
          } catch (err) {
            osHandle?.rollbackSync();
            for (const rollback of syncAppRollbacks) rollback();
            throw err;
          }

          const results = await Promise.allSettled(asyncTasks.map((t) => t.promise));
          const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
          if (!failed) {
            await finishReload();
            return;
          }

          osHandle?.rollbackSync();
          for (const rollback of syncAppRollbacks) rollback();
          const rollbacks: Promise<void>[] = [];
          results.forEach((res, idx) => {
            if (res.status === 'fulfilled') {
              rollbacks.push(
                asyncTasks[idx].rollback().catch((rollbackErr) => {
                  console.error('[__SIM__.setState] rollback failed:', rollbackErr);
                }),
              );
            }
          });
          await Promise.allSettled(rollbacks);
          throw failed.reason;
        })();
      },
    };
  return api;
}
