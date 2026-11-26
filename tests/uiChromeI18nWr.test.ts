import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRollingWeekChart,
  getRollingWeekRange,
  parseLocalRecordDate,
} from '../apps/WechatReading/pages/MyReadingPage';
import wechatReadingDefaults from '../apps/WechatReading/data/defaults.json';
import {
  REDMI_NOTE12_TURBO_CHROME,
  resolveDeviceChromeProfile,
  resolveStatusBarHeight,
} from '../os/chrome/profiles';
import { SIMULATOR_CONFIG } from '../os/data/simulatorConfig';
import { getLocale, setLocale } from '../os/locale';
import * as TimeService from '../os/TimeService';
import { resolveAppStrings } from '../os/useAppStrings';
import { strings as answerSheetStrings } from '../system/AnswerSheet/res/strings';
import { stringsEn as answerSheetStringsEn } from '../system/AnswerSheet/res/strings.en';
import { strings as browserStrings } from '../system/Browser/res/strings';
import { stringsEn as browserStringsEn } from '../system/Browser/res/strings.en';
import { strings as calculatorStrings } from '../system/Calculator/res/strings';
import { stringsEn as calculatorStringsEn } from '../system/Calculator/res/strings.en';
import { strings as calculator2Strings } from '../system/Calculator2/res/strings';
import { stringsEn as calculator2StringsEn } from '../system/Calculator2/res/strings.en';
import { evaluate } from '../system/Calculator2/utils/evaluator';
import { accessLogPlugin } from '../scripts/vite/accessLogPlugin';
import { apiGatewayPlugin } from '../scripts/vite/apiGatewayPlugin';
import { serveAppAssetsPlugin } from '../scripts/vite/appAssetsPlugin';
import { serveCdnPlugin } from '../scripts/vite/cdnPlugin';
import {
  generateLabel,
  listPublicFilesPlugin,
  runsExplorerPlugin,
} from '../scripts/vite/dataEndpointsPlugin';
import { deviceServerPlugin } from '../scripts/vite/deviceServerPlugin';
import { mapServiceWorkerPlugin } from '../scripts/vite/mapServiceWorkerPlugin';
import { tailwindCliPlugin } from '../scripts/vite/tailwindCliPlugin';

const ROOT = path.resolve(__dirname, '..');
const CJK_RE = /[\u4e00-\u9fff]/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toIsoDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function resolveDefaultsRecordsAt(anchor: Date): Array<{ date: string; duration: number }> {
  const relRe = /(\d+)([dhm])/g;
  return (wechatReadingDefaults.readingRecords as Array<{ timestamp: string; duration: number }>).map((r) => {
    const raw = r.timestamp;
    let dt: Date;
    if (raw.startsWith('-')) {
      let deltaMs = 0;
      for (const [, amount, unit] of raw.matchAll(relRe)) {
        const n = Number(amount);
        if (unit === 'd') deltaMs += n * 86_400_000;
        else if (unit === 'h') deltaMs += n * 3_600_000;
        else if (unit === 'm') deltaMs += n * 60_000;
      }
      dt = TimeService.fromTimestamp(anchor.getTime() - deltaMs);
    } else {
      dt = parseLocalRecordDate(raw);
    }
    return { date: toIsoDate(dt), duration: r.duration };
  });
}

describe('WechatReading rolling 7-day window alignment', () => {
  const WEEKDAYS_BY_JS_DAY = ['日', '一', '二', '三', '四', '五', '六'];

  it('parses YYYY-MM-DD in local calendar time without UTC date shift', () => {
    const parsed = parseLocalRecordDate('2026-01-22');
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(0);
    expect(parsed.getDate()).toBe(22);
  });

  it('handles month and year boundaries cleanly in getRollingWeekRange', () => {
    const anchor = TimeService.fromLocalParts(2026, 0, 2, 12, 0, 0);
    const { start, end } = getRollingWeekRange(anchor);
    expect(toIsoDate(start)).toBe('2025-12-27');
    expect(toIsoDate(end)).toBe('2026-01-02');
  });

  it('matches best_reading_dates_in_last_week across all 7 weekdays (Mon..Sun, Jan 2026)', () => {
    for (let offset = 0; offset < 7; offset++) {
      const anchor = TimeService.fromLocalParts(2026, 0, 26 + offset, 12, 0, 0);
      const records = resolveDefaultsRecordsAt(anchor);
      const chart = buildRollingWeekChart(records, anchor);

      expect(chart).toHaveLength(7);
      const expectedStart = TimeService.fromLocalParts(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 6);
      expect(chart[0].isoDate).toBe(toIsoDate(expectedStart));
      expect(chart[6].isoDate).toBe(toIsoDate(anchor));

      // Verify every bar's weekday label matches its actual date
      for (const item of chart) {
        const d = parseLocalRecordDate(item.isoDate!);
        expect(item.label).toBe(WEEKDAYS_BY_JS_DAY[d.getDay()]);
      }

      // Peak is always today - 5d (index 1 in [today - 6d .. today])
      const maxVal = Math.max(...chart.map((c) => c.value));
      const maxIdx = chart.findIndex((c) => c.value === maxVal);
      const expectedPeak = TimeService.fromLocalParts(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 5);
      expect(maxIdx).toBe(1);
      expect(chart[maxIdx].isoDate).toBe(toIsoDate(expectedPeak));
      expect(maxVal).toBeGreaterThanOrEqual(226);
    }
  });

  it('keeps -5d (226 min) as exact peak on all 7 weekdays in a clean week (Mar 2026)', () => {
    for (let offset = 0; offset < 7; offset++) {
      const anchor = TimeService.fromLocalParts(2026, 2, 2 + offset, 12, 0, 0);
      const records = resolveDefaultsRecordsAt(anchor);
      const chart = buildRollingWeekChart(records, anchor);
      const maxVal = Math.max(...chart.map((c) => c.value));
      const maxItem = chart.find((c) => c.value === maxVal)!;
      const expectedPeak = TimeService.fromLocalParts(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 5);
      expect(maxItem.isoDate).toBe(toIsoDate(expectedPeak));
      expect(maxVal).toBe(226);
    }
  });
});

describe('System app English i18n wiring (Browser, AnswerSheet, Calculator2, Calculator)', () => {
  const originalLocale = getLocale();
  afterEach(() => {
    setLocale(originalLocale);
  });

  const appStringTables = [
    { name: 'Browser', base: browserStrings, en: browserStringsEn },
    { name: 'AnswerSheet', base: answerSheetStrings, en: answerSheetStringsEn },
    { name: 'Calculator2', base: calculator2Strings, en: calculator2StringsEn },
    { name: 'Calculator', base: calculatorStrings, en: calculatorStringsEn },
  ] as const;

  for (const { name, base, en } of appStringTables) {
    it(`${name}: res/strings.ts and res/strings.en.ts have identical keys and zero CJK in English`, () => {
      expect(Object.keys(en).sort()).toEqual(Object.keys(base).sort());
      const resolvedEn = resolveAppStrings(base as Record<string, string>, en as Record<string, string>, 'en');
      for (const [key, value] of Object.entries(resolvedEn)) {
        expect(value, `${name}.${key} should not contain CJK in English locale`).not.toMatch(CJK_RE);
      }
      const resolvedZh = resolveAppStrings(base as Record<string, string>, en as Record<string, string>, 'zh-Hans');
      expect(resolvedZh).toBe(base);
    });
  }

  it('Calculator2 evaluate() localizes error messages for both explicit and active OS locales', () => {
    expect(evaluate('1/0', 'zh-Hans')).toEqual({
      kind: 'error',
      message: '除数不能为零',
      errorKey: 'error_divide_by_zero',
    });
    expect(evaluate('1/0', 'en')).toEqual({
      kind: 'error',
      message: 'Cannot divide by zero',
      errorKey: 'error_divide_by_zero',
    });
    expect(evaluate('(-1)!', 'en')).toEqual({
      kind: 'error',
      message: 'Not a number',
      errorKey: 'error_nan',
    });
    expect(evaluate('1++', 'en')).toEqual({
      kind: 'error',
      message: 'Syntax error',
      errorKey: 'error_syntax',
    });

    setLocale('en');
    expect(evaluate('1/0')).toEqual({
      kind: 'error',
      message: 'Cannot divide by zero',
      errorKey: 'error_divide_by_zero',
    });
    setLocale('zh-Hans');
    expect(evaluate('1/0')).toEqual({
      kind: 'error',
      message: '除数不能为零',
      errorKey: 'error_divide_by_zero',
    });
  });

  it('wires useAppStrings into all four system apps without hardcoded UI literals', () => {
    const filesUsingHook = [
      'system/Browser/BrowserApp.tsx',
      'system/AnswerSheet/pages/SheetPage.tsx',
      'system/Calculator2/components/Display.tsx',
      'system/Calculator2/components/NumericPad.tsx',
      'system/Calculator2/components/OperatorPad.tsx',
      'system/Calculator2/components/AdvancedPad.tsx',
      'system/Calculator/CalculatorApp.tsx',
    ];
    for (const rel of filesUsingHook) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(src, `${rel} should call useAppStrings(strings, stringsEn)`).toContain('useAppStrings(strings, stringsEn)');
    }

    const browserSrc = fs.readFileSync(path.join(ROOT, 'system/Browser/BrowserApp.tsx'), 'utf8');
    expect(browserSrc).not.toContain('placeholder="搜索或输入网址"');
    expect(browserSrc).not.toContain('>标签页<');
    expect(browserSrc).not.toContain('>新标签页<');
    expect(browserSrc).not.toContain("'维基百科'");
    expect(browserSrc).not.toContain("'百度'");
    expect(browserSrc).not.toContain("'知乎'");
  });
});

describe('ActivityRouteHost migration for Clock and Calculator2', () => {
  it('migrates ClockApp.tsx to persistent ActivityRouteHost without direct <Routes>', () => {
    const src = fs.readFileSync(path.join(ROOT, 'system/Clock/ClockApp.tsx'), 'utf8');
    expect(src).toContain('<ActivityRouteHost persistent={[\'/alarm\', \'/world\', \'/stopwatch\', \'/timer\']}>');
    expect(src).not.toMatch(/<Routes[\s>]/);
  });

  it('migrates Calculator2App.tsx to ActivityRouteHost without direct <Routes>', () => {
    const src = fs.readFileSync(path.join(ROOT, 'system/Calculator2/Calculator2App.tsx'), 'utf8');
    expect(src).toContain('<ActivityRouteHost>');
    expect(src).not.toMatch(/<Routes[\s>]/);
  });
});

describe('Redmi HyperOS chrome & status bar overlap fixes', () => {
  it('resolves status bar height from active DeviceChromeProfile with framework fallback', () => {
    const redmi = resolveDeviceChromeProfile({});
    expect(redmi).toBe(REDMI_NOTE12_TURBO_CHROME);
    expect(resolveStatusBarHeight(redmi, SIMULATOR_CONFIG.framework.statusBarHeight)).toBe(37);
    expect(resolveStatusBarHeight(null, SIMULATOR_CONFIG.framework.statusBarHeight)).toBe(40);
  });

  it('removes TopEdgeShadeGestureCatcher +8px header overshoot and reads active profile height', () => {
    const catcherSrc = fs.readFileSync(path.join(ROOT, 'os/components/TopEdgeShadeGestureCatcher.tsx'), 'utf8');
    expect(catcherSrc).toContain('useDeviceChromeProfile');
    expect(catcherSrc).toContain('resolveStatusBarHeight');
    expect(catcherSrc).not.toContain('statusBarHeight + 8');
  });

  it('keeps StatusBar themed fallback height consistent with active DeviceChromeProfile', () => {
    const statusBarSrc = fs.readFileSync(path.join(ROOT, 'os/components/StatusBar.tsx'), 'utf8');
    expect(statusBarSrc).toContain('resolveStatusBarHeight(chromeProfile, statusBarHeight)');
    expect(statusBarSrc).toContain('height: `${activeStatusBarHeight}px`');
  });

  it('fixes BrowserApp status bar top padding from pt-8 to pt-10', () => {
    const browserSrc = fs.readFileSync(path.join(ROOT, 'system/Browser/BrowserApp.tsx'), 'utf8');
    expect(browserSrc).not.toMatch(/\bpt-8\b/);
    expect(browserSrc).toContain('pt-10 bg-white/80');
    expect(browserSrc).toContain('data-status-bar-foreground="light"');
  });
});

describe('Modular vite.config.ts and dev HTML relocation', () => {
  it('keeps vite.config.ts concise and delegates to scripts/vite/* modules', () => {
    const viteCfg = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
    const lines = viteCfg.trim().split('\n').length;
    expect(lines).toBeLessThan(100);
    expect(viteCfg).toContain('./scripts/vite/');

    const plugins = [
      accessLogPlugin(),
      apiGatewayPlugin('development'),
      serveAppAssetsPlugin(ROOT),
      serveCdnPlugin(ROOT),
      listPublicFilesPlugin(ROOT),
      runsExplorerPlugin(ROOT),
      deviceServerPlugin(ROOT, 'development'),
      mapServiceWorkerPlugin(ROOT),
      tailwindCliPlugin(ROOT),
    ];
    expect(plugins.map((p) => p.name)).toEqual([
      'access-log',
      'api-gateway',
      'serve-app-assets',
      'serve-cdn',
      'list-public-files',
      'runs-explorer-api',
      'device-server',
      'map-service-worker',
      'tailwind-cli',
    ]);
  });

  it('preserves generateLabel formatting in dataEndpointsPlugin', () => {
    expect(generateLabel('wechat_nav_graph.json', 'nav_graph')).toBe('wechat [Schema]');
    expect(generateLabel('wechat_data_graph_v2.json', 'data_graph')).toBe('wechat [Data] (v2)');
    expect(generateLabel('alipay_action_tasks_data.jsonl', 'action_tasks')).toBe('alipay [Data]');
    expect(generateLabel('alipay_action_tasks_smoke.json', 'action_tasks')).toBe('alipay [Schema] (smoke)');
  });

  it('relocates unused nav_graph_viewer.html out of public/ while keeping run_explorer.html', () => {
    expect(fs.existsSync(path.join(ROOT, 'public/nav_graph_viewer.html'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'scripts/dev/nav_graph_viewer.html'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/run_explorer.html'))).toBe(true);
  });
});
