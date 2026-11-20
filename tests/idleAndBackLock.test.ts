import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackDispatcher } from '../os/BackDispatcher';
import { idleState } from '../os/idle';

describe('BackDispatcher frame lock fallback', () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  it('deduplicates same-turn back calls and releases via timer even when rAF never fires', async () => {
    // Simulate a hidden/throttled tab where rAF never fires.
    globalThis.requestAnimationFrame = vi.fn(() => 1) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn() as unknown as typeof cancelAnimationFrame;

    let count = 0;
    const unregister = BackDispatcher.register('test-back', () => {
      count += 1;
      return true;
    }, 100);

    try {
      expect(BackDispatcher.handleBack()).toBe(true);
      // Same-frame duplicate is suppressed.
      expect(BackDispatcher.handleBack()).toBe(false);
      expect(count).toBe(1);

      // After the fallback window (>34ms), the next back must succeed.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(BackDispatcher.handleBack()).toBe(true);
      expect(count).toBe(2);
    } finally {
      unregister();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
});

describe('os/idle scroll activity tracking', () => {
  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalMutationObserver = (globalThis as any).MutationObserver;
  const originalElement = (globalThis as any).Element;

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    (globalThis as any).MutationObserver = originalMutationObserver;
    (globalThis as any).Element = originalElement;
  });

  it('resets quietForMs when a visible container dispatches scroll', async () => {
    const listeners: Record<string, Array<(ev: { target: unknown }) => void>> = {};
    class FakeElement {
      visible: boolean;
      constructor(visible: boolean) {
        this.visible = visible;
      }
      checkVisibility() {
        return this.visible;
      }
    }
    class FakeMutationObserver {
      observe() {}
      disconnect() {}
    }

    (globalThis as any).window = { innerWidth: 412, innerHeight: 915 };
    (globalThis as any).Element = FakeElement;
    (globalThis as any).MutationObserver = FakeMutationObserver;
    (globalThis as any).document = {
      body: new FakeElement(true),
      documentElement: new FakeElement(true),
      images: [],
      fonts: { status: 'loaded' },
      addEventListener(type: string, fn: (ev: { target: unknown }) => void) {
        (listeners[type] ||= []).push(fn);
      },
    };

    idleState();
    expect(listeners.scroll?.length).toBeGreaterThanOrEqual(1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const before = idleState().quietForMs;
    expect(before).toBeGreaterThanOrEqual(40);

    // Hidden container scroll must be ignored.
    const hiddenEl = new FakeElement(false);
    for (const fn of listeners.scroll) fn({ target: hiddenEl });
    expect(idleState().quietForMs).toBeGreaterThanOrEqual(before);

    // Visible container scroll resets quietForMs.
    const visibleEl = new FakeElement(true);
    for (const fn of listeners.scroll) fn({ target: visibleEl });
    expect(idleState().quietForMs).toBeLessThan(before);
  });
});
