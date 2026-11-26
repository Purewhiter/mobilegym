/**
 * `__SIM__.resetState()`: put the phone back to a fresh boot without reloading
 * the page (bench_env calls it before every episode, then reloads itself).
 */

import { ACTION_BOOT_COMPLETED } from '../BroadcastBus';
import BroadcastBus from '../BroadcastBus';
import { resetAllAppStores } from '../appStoreRegistry';
import { resetAllOsStores } from '../createOsStore';
import { DeviceClient } from '../device/DeviceClient';
import { clearFileSystemDB, initFileSystemWithin } from '../FileSystemService';
import { TaskManager } from '../TaskManager';
import TextSelectionService from '../TextSelectionService';
import { ThemeService } from '../ThemeService';
import { now } from '../TimeService';

export async function resetStateCore(): Promise<void> {
  // 1) Drop the DeviceServer session first (bumping generation so any in-flight
  //    or queued work from the previous episode is abandoned as DeviceStaleError).
  const deletingSession = DeviceClient.resetSession();

  // 2) Reset all in-memory mirrors (app stores, persistent/volatile OS stores,
  //    providers, TaskManager, and TextSelectionService) without writing back to
  //    the old or new session.
  resetAllAppStores();
  resetAllOsStores();
  TaskManager.reset();
  TextSelectionService.hideSelectionMenu();

  // 3) Clear the file system mirror and wait for old session teardown before
  //    initializing the fresh session's file system.
  try {
    await clearFileSystemDB();
  } catch (error) {
    console.error('[SIM] clearFileSystemDB failed (non-fatal, reload will reinit):', error);
  }

  await deletingSession;
  await initFileSystemWithin(5000);

  // Re-resolve active theme defaults synchronously from the cached manifest
  // without issuing extra DeviceServer roundtrips on a freshly reset session.
  if (ThemeService.getManifest()) {
    ThemeService.resetToDefaults();
  }

  // resetAllOsStores() wiped volatile derived services (AlarmManager /
  // MediaSession) AFTER resetAllAppStores() re-published into them. Re-emit
  // BOOT_COMPLETED so app publishers re-publish from their now-default stores.
  BroadcastBus.sendBroadcast({
    action: ACTION_BOOT_COMPLETED,
    extras: { now: now() },
  });
}
