import { createDeviceAppStore } from '../../os/device/deviceStore';

export const useGalleryStore = createDeviceAppStore<Record<string, never>, Record<never, never>>(
  'gallery',
  {},
  { localKeys: [], syncSetState: true },
  () => ({}),
);
