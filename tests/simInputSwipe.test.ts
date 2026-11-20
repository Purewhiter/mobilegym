import { afterEach, expect, it, vi } from 'vitest';
import { initSimInput } from '../os/simInput';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['pointermove', 'touchmove', null])('respects %s cancellation during swipe and inertia', async cancelled => {
  class Scroller extends EventTarget {
    clientWidth = 300;
    scrollWidth = 900;
    scrollBy = vi.fn();
  }
  const scroller = new Scroller();
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', { elementFromPoint: () => scroller });
  vi.stubGlobal('HTMLElement', Scroller);
  vi.stubGlobal('getComputedStyle', () => ({ overflowX: 'auto' }));
  vi.stubGlobal('PointerEvent', Event);
  vi.stubGlobal('TouchEvent', Event);
  vi.stubGlobal('Touch', class {});
  vi.useFakeTimers();
  const move = vi.fn();
  scroller.addEventListener('pointermove', move);
  if (cancelled) scroller.addEventListener(cancelled, event => event.preventDefault());
  initSimInput();
  const swipe = window.__SIM_INPUT__!.swipe({ x: 240, y: 60 }, { x: 40, y: 60 }, { steps: 18 });
  await vi.runAllTimersAsync();
  await swipe;
  expect(move).toHaveBeenCalledTimes(18);
  if (cancelled) expect(scroller.scrollBy).not.toHaveBeenCalled();
  else expect(scroller.scrollBy.mock.calls.length).toBeGreaterThan(18);
});
