import type { Context } from 'hono';

/** One page of a list: `limit` items starting at `offset`. */
export type Page = { limit: number; offset: number };

/** Largest offset a client may ask for; deeper history needs a narrower period instead. */
const MAX_OFFSET = 100_000;

/**
 * Reads ?limit=N&offset=M. Returns null when the request names neither, so older app builds that
 * never send them keep getting the full list as before.
 */
export function readPage(c: Context, maxLimit = 200, defaultLimit = 15): Page | null {
  const rawLimit = c.req.query('limit');
  const rawOffset = c.req.query('offset');
  if (rawLimit === undefined && rawOffset === undefined) return null;
  const limit = Math.floor(Number(rawLimit ?? defaultLimit));
  const offset = Math.floor(Number(rawOffset ?? 0));
  return {
    limit: Number.isFinite(limit) ? Math.max(1, Math.min(maxLimit, limit)) : defaultLimit,
    offset: Number.isFinite(offset) ? Math.max(0, Math.min(MAX_OFFSET, offset)) : 0,
  };
}

/** Only the requested page of a list (the whole list when no page was asked for). */
export function slicePage<T>(list: T[], page: Page | null): T[] {
  return page ? list.slice(page.offset, page.offset + page.limit) : list;
}

/** Sorts newest first by a timestamp field; items without a valid time go last. */
export function newestFirst<T>(list: T[], timeOf: (item: T) => string | undefined | null): T[] {
  const time = (item: T) => {
    const t = Date.parse(timeOf(item) ?? '');
    return Number.isFinite(t) ? t : -Infinity;
  };
  return [...list].sort((a, b) => time(b) - time(a));
}
