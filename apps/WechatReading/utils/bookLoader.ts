import { holdBusy } from '@/os/idle';
import { parseBook } from './bookParser';
import type { ParsedBook } from '../data/types';

// 书籍 .txt 体积大（0.7~2.6MB/本），用 ?url 发射为独立静态资源再 fetch，
// 避开 Vite ESM 转换管线和巨型 JS chunk；同时用 holdBusy 纳入空闲检测。
const bookUrls = import.meta.glob<string>(
  '../assets/books/*.txt',
  { query: '?url', import: 'default', eager: true },
);

const cache = new Map<string, ParsedBook>();
const inflight = new Map<string, Promise<ParsedBook>>();

function findBookUrl(filename: string): string | undefined {
  const suffix = `/${filename}`;
  const key = Object.keys(bookUrls).find((k) => k.endsWith(suffix));
  return key ? bookUrls[key] : undefined;
}

export async function loadBook(filename: string): Promise<ParsedBook | null> {
  const cached = cache.get(filename);
  if (cached) return cached;

  const url = findBookUrl(filename);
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
