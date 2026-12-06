import { getLogicalDateStr } from './Timer.js';
import { createCancellableConvexQuery, DEFAULT_CLOUD_QUERY_TIMEOUT_MS } from './convexClientUtils.js';

const CLOUD_CACHE_PREFIX = 'focus10010_cloud_cache_v1:';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DELTA_DAYS = 14;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getSafeLocalStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function shiftLogicalDateStr(baseDateStr, deltaDays) {
  const [year, month, day] = baseDateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().split('T')[0];
}

function sanitizeTags(rawTags) {
  const clean = {};
  if (!rawTags || typeof rawTags !== 'object' || Array.isArray(rawTags)) {
    return clean;
  }
  for (const [key, val] of Object.entries(rawTags)) {
    if (key && !UNSAFE_KEYS.has(key) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      clean[key] = val;
    }
  }
  return clean;
}

function normalizeCacheEntry(entry) {
  if (!entry || typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
    return null;
  }
  const totalMs =
    typeof entry.totalMs === 'number' && Number.isFinite(entry.totalMs) && entry.totalMs >= 0
      ? entry.totalMs
      : 0;
  return {
    date: entry.date,
    totalMs,
    tags: sanitizeTags(entry.tags),
  };
}

function mergeTwoCachedEntries(existing, incoming, { overwriteExisting = false } = {}) {
  if (!existing) return incoming;
  if (overwriteExisting) {
    return {
      date: incoming.date,
      totalMs: incoming.totalMs,
      tags: Object.keys(incoming.tags).length > 0 ? { ...incoming.tags } : { ...existing.tags },
    };
  }
  const mergedTags = { ...existing.tags };
  for (const [k, v] of Object.entries(incoming.tags)) {
    if ((mergedTags[k] || 0) < v) {
      mergedTags[k] = v;
    }
  }
  return {
    date: incoming.date,
    totalMs: Math.max(existing.totalMs, incoming.totalMs),
    tags: mergedTags,
  };
}

function getCacheKey(userId) {
  if (!userId) return null;
  return `${CLOUD_CACHE_PREFIX}${userId}`;
}

export function readCloudStatsCache(userId) {
  const key = getCacheKey(userId);
  const ls = getSafeLocalStorage();
  if (!key || !ls) {
    return { lastFullSyncAt: 0, cachedLimit: 0, records: [] };
  }
  try {
    const raw = ls.getItem(key);
    if (!raw) return { lastFullSyncAt: 0, cachedLimit: 0, records: [] };
    const parsed = JSON.parse(raw);
    const records = Array.isArray(parsed?.records)
      ? parsed.records.map(normalizeCacheEntry).filter(Boolean)
      : [];
    records.sort((a, b) => b.date.localeCompare(a.date));
    return {
      lastFullSyncAt: typeof parsed?.lastFullSyncAt === 'number' ? parsed.lastFullSyncAt : 0,
      cachedLimit: typeof parsed?.cachedLimit === 'number' ? parsed.cachedLimit : 0,
      records,
    };
  } catch {
    return { lastFullSyncAt: 0, cachedLimit: 0, records: [] };
  }
}

export function writeCloudStatsCache(userId, cacheState) {
  const key = getCacheKey(userId);
  const ls = getSafeLocalStorage();
  if (!key || !ls) return;
  try {
    ls.setItem(key, JSON.stringify(cacheState));
  } catch (err) {
    console.warn('[cloudStatsCache] Failed to persist cloud cache:', err);
  }
}

export function upsertCloudStatsCache(
  userId,
  entries,
  { cachedLimit, syncedAt, overwriteExisting = false } = {}
) {
  if (!userId) return [];
  const current = readCloudStatsCache(userId);
  const map = new Map(current.records.map((r) => [r.date, r]));

  const list = Array.isArray(entries) ? entries : [entries];
  for (const raw of list) {
    const normalized = normalizeCacheEntry(raw);
    if (!normalized) continue;
    const prev = map.get(normalized.date) || null;
    map.set(
      normalized.date,
      mergeTwoCachedEntries(prev, normalized, { overwriteExisting })
    );
  }

  const nextRecords = Array.from(map.values()).sort((a, b) => b.date.localeCompare(a.date));
  const nextState = {
    lastFullSyncAt:
      typeof syncedAt === 'number' ? Math.max(current.lastFullSyncAt, syncedAt) : current.lastFullSyncAt,
    cachedLimit:
      typeof cachedLimit === 'number' ? Math.max(current.cachedLimit, cachedLimit) : current.cachedLimit,
    records: nextRecords,
  };
  writeCloudStatsCache(userId, nextState);
  return nextRecords;
}

function isCacheFresh(cache, requiredLimit, now = Date.now()) {
  return (
    cache.records.length > 0 &&
    cache.cachedLimit >= requiredLimit &&
    cache.lastFullSyncAt > 0 &&
    now - cache.lastFullSyncAt < CACHE_TTL_MS
  );
}

/**
 * Fetches multi-day stats from Convex using a 14-day delta query (`sinceDate`) when a fresh
 * per-user cache is present, reducing DB document reads from 90-400 docs down to <=14 docs.
 */
export function fetchCloudStatsWithDeltaCache({
  convex,
  queryRef,
  userId,
  fullLimit = 400,
  deltaDays = DEFAULT_DELTA_DAYS,
  forceRefresh = false,
  timeoutMs = DEFAULT_CLOUD_QUERY_TIMEOUT_MS,
}) {
  const cache = readCloudStatsCache(userId);
  const useDelta = !forceRefresh && isCacheFresh(cache, fullLimit);
  const queryArgs = useDelta
    ? {
        limit: deltaDays + 2,
        sinceDate: shiftLogicalDateStr(getLogicalDateStr(), -deltaDays),
      }
    : { limit: fullLimit };

  const request = createCancellableConvexQuery(convex, queryRef, queryArgs, timeoutMs);

  const promise = request.promise.then((rows) => {
    const incoming = Array.isArray(rows) ? rows : [];
    const now = Date.now();
    const mergedRecords = upsertCloudStatsCache(userId, incoming, {
      cachedLimit: useDelta ? cache.cachedLimit : fullLimit,
      syncedAt: useDelta ? cache.lastFullSyncAt : now,
      overwriteExisting: true,
    });
    return {
      records: mergedRecords,
      usedDelta: useDelta,
    };
  });

  return {
    promise,
    cancel: request.cancel,
    cachedRecords: cache.records,
  };
}

/**
 * Fetches streak stats using a small delta window when full/90d history is already cached locally.
 */
export function fetchStreakStatsWithDeltaCache({
  convex,
  queryRef,
  userId,
  fullDays = 90,
  deltaDays = DEFAULT_DELTA_DAYS,
  timeoutMs = DEFAULT_CLOUD_QUERY_TIMEOUT_MS,
}) {
  const cache = readCloudStatsCache(userId);
  const useDelta = isCacheFresh(cache, fullDays);
  const days = useDelta ? deltaDays : fullDays;

  const request = createCancellableConvexQuery(convex, queryRef, { days }, timeoutMs);

  const promise = request.promise.then((rows) => {
    const incoming = Array.isArray(rows) ? rows : [];
    const now = Date.now();
    const mergedRecords = upsertCloudStatsCache(userId, incoming, {
      cachedLimit: useDelta ? cache.cachedLimit : fullDays,
      syncedAt: useDelta ? cache.lastFullSyncAt : now,
      overwriteExisting: true,
    });
    return {
      records: mergedRecords,
      usedDelta: useDelta,
    };
  });

  return {
    promise,
    cancel: request.cancel,
    cachedRecords: cache.records,
  };
}
