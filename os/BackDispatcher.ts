import { clearAmbientTimeout, setAmbientTimeout } from './idle';

type BackHandler = {
  id: string;
  priority: number;
  handler: () => boolean;
};

const handlers = new Map<string, BackHandler>();

// 帧级去重：浏览器的 mouseup→click 在同一帧内触发，
// 当 edge-swipe(mouseup) 和 backdrop.onClick(click) 都调用 handleBack() 时，
// 只有第一次生效，第二次被锁跳过。rAF 在下一帧释放锁；
// 后台或无截图 headless 标签页下 rAF 可能延迟，附带 34ms 兜底释放，避免吞掉后续的返回键。
let _backLock = false;
let _backLockRaf: number | null = null;
let _backLockTimer: ReturnType<typeof setTimeout> | null = null;

function releaseBackLock(): void {
  _backLock = false;
  if (_backLockRaf !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(_backLockRaf);
  }
  _backLockRaf = null;
  if (_backLockTimer !== null) {
    clearAmbientTimeout(_backLockTimer);
    _backLockTimer = null;
  }
}

export const BackDispatcher = {
  register(id: string, handler: () => boolean, priority: number = 0): () => void {
    if (!id || typeof handler !== 'function') return () => {};
    handlers.set(id, { id, priority, handler });
    return () => {
      const current = handlers.get(id);
      if (current && current.handler === handler) {
        handlers.delete(id);
      }
    };
  },

  handleBack(): boolean {
    if (_backLock) return false;

    const chain = [...handlers.values()].sort((a, b) => b.priority - a.priority);
    for (const item of chain) {
      try {
        if (item.handler()) {
          _backLock = true;
          if (typeof requestAnimationFrame === 'function') {
            _backLockRaf = requestAnimationFrame(releaseBackLock);
          }
          _backLockTimer = setAmbientTimeout(releaseBackLock, 34);
          return true;
        }
      } catch (err) {
        console.error(`[BackDispatcher] handler failed: ${item.id}`, err);
      }
    }
    return false;
  },
};

export default BackDispatcher;
