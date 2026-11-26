import { useMemo } from 'react';
import { useDeviceQuery } from '../../../os/device/deviceStore';
import type { RedditPost } from '../types';

// Posts come from the device server's views (apps/Reddit/device), already merged
// with this session's posts, edits and deletions (utils/view.ts); a page asks
// only for what it shows.

const EMPTY_POSTS: RedditPost[] = Object.freeze([]) as readonly RedditPost[] as RedditPost[];
const EMPTY_BY_ID: Record<string, RedditPost> = Object.freeze({}) as Record<string, RedditPost>;

/** The first `limit` feed posts (the user's own first) and the feed's length. */
export function useRedditFeed(limit: number): {
  posts: RedditPost[];
  total: number;
  loading: boolean;
  error: unknown;
  retry: () => void;
} {
  const { data, loading, error, retry } = useDeviceQuery<{ posts: RedditPost[]; total: number }>(
    'reddit', 'feedPage', { limit }, true, { keepPrevious: true },
  );
  return {
    posts: data?.posts ?? EMPTY_POSTS,
    total: data?.total ?? 0,
    loading,
    error,
    retry,
  };
}

/** Search hits (title, body, author or community), at most 50, with query status. */
export function useRedditSearchPostsQuery(query: string): {
  posts: RedditPost[];
  loading: boolean;
  error: unknown;
  retry: () => void;
} {
  const q = query.trim();
  const { data, loading, error, retry } = useDeviceQuery<RedditPost[]>(
    'reddit', 'searchPosts', { query: q }, Boolean(q), { keepPrevious: true },
  );
  return {
    posts: q ? data ?? EMPTY_POSTS : EMPTY_POSTS,
    loading: Boolean(q) && loading,
    error: q ? error : undefined,
    retry,
  };
}

/** Search hits (title, body, author or community), at most 50. */
export function useRedditSearchPosts(query: string): RedditPost[] {
  return useRedditSearchPostsQuery(query).posts;
}

export function useRedditPostByIdQuery(id: string | null | undefined): {
  post: RedditPost | null;
  loading: boolean;
  error: unknown;
  retry: () => void;
} {
  const { data, loading, error, retry } = useDeviceQuery<RedditPost | null>(
    'reddit', 'viewPost', { id: id ?? '' }, Boolean(id),
  );
  return {
    post: id ? data ?? null : null,
    loading: Boolean(id) && loading,
    error: id ? error : undefined,
    retry,
  };
}

export function useRedditPostById(id: string | null | undefined): RedditPost | null {
  return useRedditPostByIdQuery(id).post;
}

/** Posts by id (missing or deleted ones left out), with query status. */
export function useRedditPostsByIdsQuery(ids: string[]): {
  postsById: Record<string, RedditPost>;
  loading: boolean;
  error: unknown;
  retry: () => void;
} {
  const key = useMemo(() => [...new Set(ids.filter(Boolean))].sort(), [ids]);
  const { data, loading, error, retry } = useDeviceQuery<Record<string, RedditPost>>(
    'reddit', 'viewPostsByIds', { ids: key }, key.length > 0, { keepPrevious: true },
  );
  return {
    postsById: key.length > 0 ? data ?? EMPTY_BY_ID : EMPTY_BY_ID,
    loading: key.length > 0 && loading,
    error: key.length > 0 ? error : undefined,
    retry,
  };
}

/** Posts by id (missing or deleted ones left out). */
export function useRedditPostsByIds(ids: string[]): Record<string, RedditPost> {
  return useRedditPostsByIdsQuery(ids).postsById;
}
