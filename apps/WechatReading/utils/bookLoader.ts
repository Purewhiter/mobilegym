import { holdBusy } from '@/os/idle';
import { cdn } from '../../../os/utils/cdn';
import { parseBook } from './bookParser';
import type { ParsedBook } from '../data/types';

// 书籍 .txt 体积大（0.7~2.6MB/本），托管在 mobilegym-data/wechat_reading/books/
// 经 /cdn/ 按需 fetch，避开 Git/dist 打包体积膨胀；同时用 holdBusy 纳入空闲检测。
const cache = new Map<string, ParsedBook>();
const inflight = new Map<string, Promise<ParsedBook>>();

export function getBookUrl(filename: string): string | undefined {
  const cleaned = filename.trim();
  if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('..')) {
    return undefined;
  }
  return cdn(`wechat_reading/books/${encodeURIComponent(cleaned)}`);
}

export async function loadBook(filename: string): Promise<ParsedBook | null> {
  const cached = cache.get(filename);
  if (cached) return cached;

  const url = getBookUrl(filename);
  if (!url) return null;

  let loading = inflight.get(filename);
  if (!loading) {
    loading = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return res.text();
      })
      .then((raw) => {
        const parsed = parseBook(raw);
        cache.set(filename, parsed);
        inflight.delete(filename);
        return parsed;
      })
      .catch((err) => {
        inflight.delete(filename);
        throw err;
      });
    holdBusy(loading);
    inflight.set(filename, loading);
  }
  return loading;
}

export function getCachedBook(filename: string): ParsedBook | null {
  return cache.get(filename) ?? null;
}
