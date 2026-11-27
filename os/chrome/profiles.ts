export const DEVICE_CHROME_PROFILE_PREFERENCE = 'device_chrome_profile';
export const DEVICE_CHROME_SNAPSHOT_PREFERENCE = 'device_chrome_snapshot';
export const DEFAULT_DEVICE_CHROME_ID = 'default';

export interface DeviceChromeProfile {
  id: string;
  display: { physicalSize: readonly [number, number]; pixelsPerCssPixel: number };
  statusBar: {
    height: number;
    clockLeft: number;
    clockTop: number;
    clockHeight: number;
    clockFontSize: number;
    rightInset: number;
    iconsTop: number;
    iconSide: number;
    batteryWidth: number;
    batteryHeight: number;
    chargeWidth: number;
  };
  gesture: { width: number; height: number; bottom: number; touchHeight: number; opacityDark: number; opacityLight: number; colorDark: string; colorLight: string; rasterOffsetX?: number; rasterOffsetY?: number };
}

const px = (physical: number) => physical / 3;

export const DEFAULT_DEVICE_CHROME: DeviceChromeProfile = {
  id: DEFAULT_DEVICE_CHROME_ID,
  display: { physicalSize: [1080, 2400], pixelsPerCssPixel: 3 },
  // Default 1080x2400 @3x device status bar and gesture bar geometry.
  statusBar: {
    height: px(111), clockLeft: px(71), clockTop: px(14), clockHeight: px(80), clockFontSize: px(42),
    rightInset: px(62), iconsTop: px(24), iconSide: px(60), batteryWidth: px(84), batteryHeight: px(60), chargeWidth: px(24),
  },
  gesture: { width: px(456), height: 1.8499756 * 2, bottom: px(18), touchHeight: px(48), opacityDark: 166 / 255, opacityLight: 166 / 255, colorDark: '#191919', colorLight: '#ffffff' },
};

export const DEVICE_CHROME_PROFILES: Readonly<Record<string, DeviceChromeProfile>> = {
  [DEFAULT_DEVICE_CHROME_ID]: DEFAULT_DEVICE_CHROME,
};

/** A recorded compositor/drawing state, scoped to one profile and foreground app. */
export function withDeviceChromeSnapshot(profile: DeviceChromeProfile | null, value: unknown, appId?: string | null): DeviceChromeProfile | null {
  if (!profile || !value || typeof value !== 'object' || Array.isArray(value)) return profile;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.profileId !== profile.id || snapshot.appId !== appId) return profile;
  const offset = snapshot.navigationRasterOffsetPhysical;
  if (!offset || typeof offset !== 'object' || Array.isArray(offset)) return profile;
  const { x, y } = offset as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 30 || Math.abs(y) > 30) return profile;
  const scale = profile.display.pixelsPerCssPixel;
  return { ...profile, gesture: { ...profile.gesture, rasterOffsetX: x / scale, rasterOffsetY: y / scale } };
}

function explicitProfile(id: string): DeviceChromeProfile | null {
  return Object.hasOwn(DEVICE_CHROME_PROFILES, id) ? DEVICE_CHROME_PROFILES[id] : null;
}

/**
 * System-wide chrome: the default device chrome profile is used across the
 * launcher, recents and every app. Only an explicit preference changes it
 * (`legacy` or an unknown ID falls back to the legacy drawn status bar).
 */
export function resolveDeviceChromeProfile(input: { preference?: unknown }): DeviceChromeProfile | null {
  const preference = typeof input.preference === 'string' ? input.preference.trim() : '';
  if (preference && preference !== 'auto') return explicitProfile(preference);
  return DEFAULT_DEVICE_CHROME;
}

/** Active status bar height in CSS px: follows the active chrome profile, falling back to framework default. */
export function resolveStatusBarHeight(profile: DeviceChromeProfile | null, fallbackHeight: number): number {
  return profile ? profile.statusBar.height : fallbackHeight;
}
