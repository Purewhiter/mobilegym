/**
 * `__SIM__.resetState()`: put the phone back to a fresh boot without reloading
 * the page (bench_env calls it before every episode, then reloads itself).
 */

import { ACTION_BOOT_COMPLETED } from '../BroadcastBus';
import BroadcastBus from '../BroadcastBus';
import { resetAllAppStores } from '../createAppStore';
import { resetAllOsStores } from '../createOsStore';
import { beginPersistReset, cancelAllPending as cancelAllPendingPersistWrites } from '../debouncedPersist';
import { DeviceClient } from '../device/DeviceClient';
import { clearFileSystemDB, initFileSystemWithin } from '../FileSystemService';
import { restoreScenarioOverrides } from '../managers/registry';
import { OsStateStore } from '../OsStateStore';
import * as RandomService from '../RandomService';
import { TaskManager } from '../TaskManager';
import TextSelectionService from '../TextSelectionService';
import { ThemeService } from '../ThemeService';
import { now } from '../TimeService';

export async function resetStateCore(): Promise<void> {
  // 顺序很关键 — 解释见 createAppStore.ts:resetAllAppStores 注释。
  //   0) beginPersistReset: 翻开 reset gate。即便有 effect 在后续异步窗口触发
  //      setState 排进 pending, 之后 page.goto 触发的 beforeunload → flushAll
  //      看到 gate 已开 → 直接 clear timer 不写 localStorage。模块级 flag, page
  //      reload 后新文档重新加载本模块自动回到 false。
  //   1) 内存 reset: app + OS stores 全部回到 initialState。setState 会触发
  //      persist 写入排到 debounce 队列。
  //   2) cancelAllPending: 把 step 1 的 pending 写入丢掉, 否则 page.goto 时
  //      的 beforeunload → flushAll 会把这些"reset 后的 initial"写入 localStorage,
  //      同时 reset 前残留的末态 setState 若仍在 debounce 队列里也会被一起 flush。
  //   3) localStorage.clear + 清空 OS 单例内存缓存 (RandomService /
  //      managers/registry / ThemeService), 保证无 reload 的 resetState() 也干净。
  //   4) 清空文件系统镜像并等待 device session 删除与重新初始化期间, 旧 page
  //      仍存活, React effect cleanup / 用户操作可能再次 setState 排入 pending。
  //      所以在 await 后面再清一次 pending + localStorage 兜底, 把期间的脏写丢掉。
  //   5) 第二次 sweep 之后到 Python page.goto 之间仍有 effect 窗口, 但 gate 已开,
  //      beforeunload flushAll 会跳过。
  beginPersistReset();
  // Device-backed app data lives in the device session: drop it so the next
  // page load starts a fresh phone.
  const deletingSession = DeviceClient.resetSession();
  resetAllAppStores();
  resetAllOsStores();
  OsStateStore.reset();
  TaskManager.reset();

  cancelAllPendingPersistWrites();
  localStorage.clear();

  // Clear in-memory caches for localStorage-backed OS singletons so no-reload
  // `resetState()` sees fresh defaults immediately.
  RandomService._resetForTests();
  restoreScenarioOverrides({});
  if (ThemeService.getManifest()) {
    await ThemeService.init();
  }

  // TextSelectionService is opted out of the registry (DOM refs in state),
  // so reset it manually to avoid stale targetElement / menu state.
  TextSelectionService.hideSelectionMenu();
  try {
    await clearFileSystemDB();
  } catch (error) {
    console.error('[SIM] clearFileSystemDB failed (non-fatal, reload will reinit):', error);
  }
  // Load the new session's file system, as a boot does (OSContext): open pages that
  // read it fill in again (useFileSystemVersion), and apps already loaded once do
  // not wait for it again. Awaited: callers reload right after reset, and the page
  // must have stored the new session id by then, or the server keeps an orphan.
  // Capped, so a request stuck from the last episode cannot hang the reset.
  await deletingSession;
  await initFileSystemWithin(5000);

  // Second sweep: 关闭 reset await 窗口期内任何新的 persist 排队。
  cancelAllPendingPersistWrites();
  localStorage.clear();

  // resetAllOsStores() wiped the volatile derived services (AlarmManager /
  // MediaSession) AFTER resetAllAppStores() re-published into them, leaving
  // them empty. Re-emit BOOT_COMPLETED (as a soft reboot would) so the app
  // publishers re-publish from their now-default stores. Mirrors how
  // Android apps re-register alarms / sessions on BOOT_COMPLETED. The
  // reload() variant gets a fresh BOOT_COMPLETED from the mount effect, so
  // this only matters for the no-reload resetState() path.
  BroadcastBus.sendBroadcast({
    action: ACTION_BOOT_COMPLETED,
    extras: { now: now() },
  });
}
