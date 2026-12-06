import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { getLogicalDateStr } from '../logic/Timer';
import { STORAGE_MODES, getStorageMode, subscribeStorageMode } from '../logic/Storage';
import { getAllLocalStats, subscribeLocalStats } from '../logic/localStatsDb';
import { fetchStreakStatsWithDeltaCache } from '../logic/cloudStatsCache';

const STREAK_THRESHOLD_MS = 1800000; // 30 minutes
const CLOUD_STREAK_DAYS = 90;
const LOCAL_STREAK_DAYS = 365;
const CLOUD_QUERY_TIMEOUT_MS = 5000;

function shiftLogicalDateStr(baseDateStr, daysAgo) {
  const [year, month, day] = baseDateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCDate(dt.getUTCDate() - daysAgo);
  return dt.toISOString().split('T')[0];
}

export default function StreakBadge({ user, dailyTotal = 0, storageMode: propStorageMode }) {
  const convex = useConvex();
  const externalStorageMode = useSyncExternalStore(
    subscribeStorageMode,
    getStorageMode,
    () => STORAGE_MODES.LOCAL
  );
  const storageMode = propStorageMode ?? externalStorageMode;

  const userIdentityKey = user ? (user.id ?? user) : null;
  const scopeKey =
    storageMode === STORAGE_MODES.LOCAL
      ? 'local'
      : user
        ? `cloud:${user.id ?? 'signed-in'}`
        : 'cloud:anon';

  const [streakState, setStreakState] = useState({ key: '', data: [] });

  useEffect(() => {
    let cancelled = false;

    if (storageMode === STORAGE_MODES.LOCAL) {
      const loadLocal = async () => {
        try {
          const rows = await getAllLocalStats();
          if (!cancelled) {
            setStreakState({ key: scopeKey, data: Array.isArray(rows) ? rows : [] });
          }
        } catch (err) {
          console.warn('[StreakBadge] Failed to read local stats:', err);
          if (!cancelled) {
            setStreakState({ key: scopeKey, data: [] });
          }
        }
      };

      loadLocal();
      const unsubscribe = subscribeLocalStats(() => {
        loadLocal();
      });

      return () => {
        cancelled = true;
        unsubscribe();
      };
    }

    if (!user) {
      return () => {
        cancelled = true;
      };
    }

    const request = fetchStreakStatsWithDeltaCache({
      convex,
      queryRef: api.stats.getStreakStats,
      userId: userIdentityKey,
      fullDays: CLOUD_STREAK_DAYS,
      timeoutMs: CLOUD_QUERY_TIMEOUT_MS,
    });

    const loadCloud = async () => {
      try {
        const { records } = await request.promise;
        if (!cancelled) {
          setStreakState({ key: scopeKey, data: Array.isArray(records) ? records : [] });
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[StreakBadge] Cloud streak fetch failed, falling back to local stats:', err);
        if (request.cachedRecords.length > 0) {
          setStreakState({ key: scopeKey, data: request.cachedRecords });
          return;
        }
        try {
          const localRows = await getAllLocalStats();
          if (!cancelled) {
            setStreakState({ key: scopeKey, data: Array.isArray(localRows) ? localRows : [] });
          }
        } catch {
          if (!cancelled) {
            setStreakState({ key: scopeKey, data: [] });
          }
        }
      }
    };

    loadCloud();

    return () => {
      cancelled = true;
      request.cancel();
    };
  }, [convex, scopeKey, storageMode, user, userIdentityKey]);

  const streak = useMemo(() => {
    const streakData = streakState.key === scopeKey ? streakState.data : [];
    const today = getLogicalDateStr();
    const byDate = new Map();

    for (const entry of streakData) {
      if (!entry?.date) continue;
      const prev = byDate.get(entry.date) || 0;
      const next =
        typeof entry.totalMs === 'number' && Number.isFinite(entry.totalMs) ? entry.totalMs : 0;
      if (next > prev) {
        byDate.set(entry.date, next);
      }
    }

    // Overlay live dailyTotal so the badge updates immediately at 30m without re-querying Convex
    const liveMs =
      typeof dailyTotal === 'number' && Number.isFinite(dailyTotal) && dailyTotal > 0
        ? dailyTotal
        : 0;
    byDate.set(today, Math.max(byDate.get(today) || 0, liveMs));

    const maxDays = storageMode === STORAGE_MODES.LOCAL ? LOCAL_STREAK_DAYS : CLOUD_STREAK_DAYS;
    let count = 0;

    for (let i = 0; i < maxDays; i += 1) {
      const expectedDate = shiftLogicalDateStr(today, i);
      const ms = byDate.get(expectedDate) || 0;

      if (i === 0 && ms < STREAK_THRESHOLD_MS) {
        // Today hasn't hit threshold yet - check from yesterday
        continue;
      }

      if (ms >= STREAK_THRESHOLD_MS) {
        count += 1;
      } else if (i > 0) {
        break;
      }
    }

    return count;
  }, [dailyTotal, scopeKey, storageMode, streakState]);

  if (storageMode === STORAGE_MODES.CLOUD && !user) {
    return null;
  }

  return (
    <div className="relative group" title={`${streak} day streak! Focus 30+ min daily to keep it going.`}>
      <div
        className={`glass-panel rounded-full px-3 py-1.5 flex items-center gap-1.5 border border-white/20 shadow-lg transition-all ${
          streak >= 7 ? 'border-primary/30' : ''
        }`}
      >
        <span className={`text-sm ${streak >= 7 ? 'animate-pulse' : ''}`}>🔥</span>
        <span
          className={`text-sm font-bold tabular-nums ${
            streak > 0 ? 'text-primary' : 'text-primary/30'
          }`}
        >
          {streak}
        </span>
      </div>

      {/* Tooltip */}
      <div className="absolute top-full mt-2 left-1/2 -translate-x-1/2 glass-panel rounded-lg px-3 py-2 border border-white/20 shadow-xl opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
        <p className="text-[11px] text-primary">
          {streak > 0
            ? `${streak} day streak! Keep going! 💪`
            : 'Focus 30+ min today to start a streak'}
        </p>
      </div>
    </div>
  );
}
