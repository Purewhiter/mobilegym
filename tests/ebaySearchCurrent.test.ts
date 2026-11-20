import { describe, expect, it, vi } from 'vitest';
import { useEbayStore } from '../apps/Ebay/state';
import { subscribeDeviceData } from '../os/device/deviceStore';

vi.mock('../os/device/DeviceClient', async () => {
  const { createEbayModule } = await import('../apps/Ebay/device');
  const { memoryDeviceClient } = await import('./support/memoryDevice');
  return memoryDeviceClient([createEbayModule()]);
});

describe('eBay search summaries', () => {
  it('writes a changed summary once and ignores identical results from a query refresh', async () => {
    await useEbayStore.ensureSynced();
    const onChange = vi.fn();
    const unsubscribe = subscribeDeviceData('ebay', onChange);
    const setCurrent = useEbayStore.getState().setSearchCurrent;
    try {
      const summary = { query: 'dyson', conditions: ['二手'], resultsCount: 3 };
      await Promise.all([setCurrent(summary), setCurrent({ ...summary, conditions: ['二手'] })]);
      await setCurrent({ ...summary, conditions: ['二手'] });
      expect(onChange).toHaveBeenCalledTimes(1);

      await setCurrent({ ...summary, resultsCount: 4 });
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(useEbayStore.getState().search.current).toMatchObject({ ...summary, resultsCount: 4 });
    } finally {
      unsubscribe();
    }
  });
});
