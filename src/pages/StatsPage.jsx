import { useAppUser } from '../logic/authContext';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useNavigate } from 'react-router-dom';
import './StatsPage.css';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { generateFocusReport } from '../logic/generateFocusReport';
import { TAG_COLORS } from '../logic/tags';
import { getLogicalDateStr } from '../logic/Timer';
import { STORAGE_MODES, getStorageMode, subscribeStorageMode } from '../logic/Storage';
import {
  exportLocalStatsJson,
  getAllLocalStats,
  importLocalStatsJson,
  parseImportStatEntries,
  subscribeLocalStats,
} from '../logic/localStatsDb';
import { createCancellableTimeout } from '../logic/convexClientUtils';
import { fetchCloudStatsWithDeltaCache, upsertCloudStatsCache } from '../logic/cloudStatsCache';

const CLOUD_STATS_LIMIT = 400;
const CLOUD_QUERY_TIMEOUT_MS = 5000;
const SUGGESTION_TIMEOUT_MS = 9000;
const IMPORT_MUTATION_TIMEOUT_MS = 8000;
const IMPORT_BATCH_CHUNK_SIZE = 500;
const STREAK_THRESHOLD_MS = 1800000;

function shiftLogicalDate(baseDateStr, deltaDays) {
  const [year, month, day] = baseDateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt;
}

function buildLocalCoachingSuggestion(stats, comparePeriod) {
  if (!stats) {
    return 'Start a 30-minute focus session today to begin tracking your momentum.';
  }

  const periodNoun =
    comparePeriod === 'weekly' ? 'week' : comparePeriod === 'monthly' ? 'month' : 'year';
  const topTag = stats.topTags[0];
  const topTagClause = topTag ? `, led by ${topTag.name} (${topTag.percent}%)` : '';
  const totalAllTime = Number(stats.totalAllTimeHours) || 0;
  const periodHours = Number(stats.thisWeekHours) || 0;

  if (totalAllTime === 0 && periodHours === 0) {
    return 'Log your first 30-minute focus session today to start a streak and unlock personalized tag insights.';
  }

  if (stats.percentChange >= 15) {
    const sign = stats.percentChange >= 0 ? '+' : '';
    return `You logged ${stats.thisWeekHours}h this ${periodNoun} (${sign}${stats.percentChange}% vs last ${periodNoun})${topTagClause}. Protect your ${stats.currentStreak}-day streak and ${stats.consistency}% consistency by keeping daily output near ${stats.dailyAverage}h.`;
  }

  if (stats.percentChange <= -15 && Number(stats.lastWeekHours) > 0) {
    return `Focus dipped ${stats.percentChange}% to ${stats.thisWeekHours}h from ${stats.lastWeekHours}h last ${periodNoun}${topTagClause}. Schedule one 30-minute block today to defend your ${stats.currentStreak}-day streak and lift ${stats.consistency}% consistency.`;
  }

  const sign = stats.percentChange >= 0 ? '+' : '';
  return `You are averaging ${stats.dailyAverage}h/day (${stats.thisWeekHours}h this ${periodNoun}, ${sign}${stats.percentChange}%)${topTagClause} with ${stats.consistency}% consistency and a ${stats.currentStreak}-day streak. Add one focused block toward your 72h weekly goal (${stats.actualThisWeekHours}h logged).`;
}

function extractEntriesForCloudImport(jsonText) {
  return parseImportStatEntries(jsonText).map((entry) => ({
    date: entry.date,
    totalMs: entry.totalMs,
    laps: entry.laps,
    tags: entry.tags,
  }));
}

export default function StatsPage() {
  const navigate = useNavigate();
  const convex = useConvex();
  const heatmapScrollRef = useRef(null);
  const fileInputRef = useRef(null);
  const exportMenuRef = useRef(null);

  const { user, isLoaded } = useAppUser();
  const isClerkLoading = isLoaded === false;

  const storageMode = useSyncExternalStore(
    subscribeStorageMode,
    getStorageMode,
    () => STORAGE_MODES.LOCAL
  );

  const userIdentityKey = user ? (user.id ?? user) : null;
  const scopeKey =
    storageMode === STORAGE_MODES.LOCAL
      ? 'local'
      : user
        ? `cloud:${user.id ?? 'signed-in'}`
        : 'cloud:anon';

  const [dataState, setDataState] = useState({
    key: '',
    records: null,
    isFallback: false,
    fallbackNotice: null,
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [comparePeriod, setComparePeriod] = useState('weekly');
  const [compareOffset, setCompareOffset] = useState(1);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState(false);
  const [feedback, setFeedback] = useState(null); // { type: 'success' | 'error', text: string }

  const [cloudSuggestionState, setCloudSuggestionState] = useState({
    key: '',
    text: null,
    source: null,
    loading: false,
  });

  useEffect(() => {
    let cancelled = false;

    if (storageMode === STORAGE_MODES.LOCAL) {
      const loadLocal = async () => {
        try {
          const rows = await getAllLocalStats();
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: Array.isArray(rows) ? rows : [],
              isFallback: false,
              fallbackNotice: null,
            });
          }
        } catch (err) {
          console.warn('[StatsPage] Failed to load local stats:', err);
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: [],
              isFallback: false,
              fallbackNotice: null,
            });
          }
        } finally {
          if (!cancelled) {
            setIsRefreshing(false);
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

    const request = fetchCloudStatsWithDeltaCache({
      convex,
      queryRef: api.stats.getStats,
      userId: userIdentityKey,
      fullLimit: CLOUD_STATS_LIMIT,
      forceRefresh: refreshTick > 0,
      timeoutMs: CLOUD_QUERY_TIMEOUT_MS,
    });

    const loadCloud = async () => {
      try {
        const { records } = await request.promise;
        if (!cancelled) {
          setDataState({
            key: scopeKey,
            records: Array.isArray(records) ? records : [],
            isFallback: false,
            fallbackNotice: null,
          });
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[StatsPage] Cloud stats fetch failed, falling back to cached/local stats:', err);
        if (request.cachedRecords.length > 0) {
          setDataState({
            key: scopeKey,
            records: request.cachedRecords,
            isFallback: true,
            fallbackNotice: 'Cloud sync unavailable — showing cached stats.',
          });
          return;
        }
        try {
          const localRows = await getAllLocalStats();
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: Array.isArray(localRows) ? localRows : [],
              isFallback: true,
              fallbackNotice: 'Cloud sync unavailable — showing local stats.',
            });
          }
        } catch {
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: [],
              isFallback: true,
              fallbackNotice: 'Cloud sync unavailable — showing local stats.',
            });
          }
        }
      } finally {
        if (!cancelled) {
          setIsRefreshing(false);
        }
      }
    };

    loadCloud();

    return () => {
      cancelled = true;
      request.cancel();
    };
  }, [convex, refreshTick, scopeKey, storageMode, user, userIdentityKey]);

  // Close export dropdown on outside click
  useEffect(() => {
    if (!isExportMenuOpen) return undefined;
    const handleDocClick = (e) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setIsExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleDocClick);
    return () => document.removeEventListener('mousedown', handleDocClick);
  }, [isExportMenuOpen]);

  // Auto-clear import/backup feedback banner
  useEffect(() => {
    if (!feedback) return undefined;
    const timer = setTimeout(() => {
      setFeedback(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [feedback]);

  const fetchedData = dataState.key === scopeKey ? dataState.records : null;
  const isFallback = dataState.key === scopeKey ? dataState.isFallback : false;
  const fallbackNotice = dataState.key === scopeKey ? dataState.fallbackNotice : null;

  const stats = useMemo(() => {
    if (!fetchedData) return null;

    const dataMap = {};
    const dayByDate = new Map();

    fetchedData.forEach((d) => {
      if (!d?.date) return;
      const ms = d.totalMs || 0;
      const prev = dayByDate.get(d.date);
      dataMap[d.date] = Math.max(dataMap[d.date] || 0, ms);
      if (!prev || ms >= (prev.totalMs || 0)) {
        dayByDate.set(d.date, d);
      }
    });

    const todayStr = getLogicalDateStr();
    const todayUtc = shiftLogicalDate(todayStr, 0);

    let thisPeriodMs = 0;
    let lastPeriodMs = 0;

    if (comparePeriod === 'weekly') {
      for (let i = 0; i < 7; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        thisPeriodMs += dataMap[key] || 0;
      }
      for (let i = 7; i < 14; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        lastPeriodMs += dataMap[key] || 0;
      }
    } else if (comparePeriod === 'monthly') {
      for (let i = 0; i < 28; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        thisPeriodMs += dataMap[key] || 0;
      }
      for (let i = 28; i < 56; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        lastPeriodMs += dataMap[key] || 0;
      }
    } else {
      for (let i = 0; i < 365; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        thisPeriodMs += dataMap[key] || 0;
      }
      for (let i = 365; i < 730; i += 1) {
        const key = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
        lastPeriodMs += dataMap[key] || 0;
      }
    }

    const thisWeekHours = (thisPeriodMs / 3600000).toFixed(1);
    const lastWeekHours = (lastPeriodMs / 3600000).toFixed(1);
    const divisor =
      comparePeriod === 'weekly'
        ? 7
        : comparePeriod === 'monthly'
          ? 28
          : Math.max(1, Object.keys(dataMap).length || 1);
    const dailyAverage = (thisPeriodMs / 3600000 / divisor).toFixed(1);

    let percentChange = 0;
    if (lastPeriodMs > 0) {
      percentChange = Math.round(((thisPeriodMs - lastPeriodMs) / lastPeriodMs) * 100);
    } else if (thisPeriodMs > 0) {
      percentChange = 100;
    }

    let bestDayMs = 0;
    let bestDayStr = 'None';
    let totalAllTimeMs = 0;
    Object.entries(dataMap).forEach(([date, ms]) => {
      totalAllTimeMs += ms;
      if (ms > bestDayMs) {
        bestDayMs = ms;
        bestDayStr = shiftLogicalDate(date, 0).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC',
        });
      }
    });
    const totalAllTimeHours = (totalAllTimeMs / 3600000).toFixed(1);

    const heatmapDays = [];
    for (let i = 364; i >= 0; i -= 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      heatmapDays.push({
        date: dateStr,
        displayDate: shiftLogicalDate(dateStr, 0).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC',
        }),
        totalMs: dataMap[dateStr] || 0,
      });
    }

    const barChartData = [];
    let maxChartMs = 1;
    if (comparePeriod === 'weekly') {
      for (let i = 6; i >= 0; i -= 1) {
        const d1 = shiftLogicalDate(todayStr, -i);
        const currMs = dataMap[d1.toISOString().split('T')[0]] || 0;

        const d2 = shiftLogicalDate(todayStr, -i - compareOffset * 7);
        const prevMs = dataMap[d2.toISOString().split('T')[0]] || 0;

        maxChartMs = Math.max(maxChartMs, currMs, prevMs);
        barChartData.push({
          label: d1.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
          currMs,
          prevMs,
        });
      }
    } else if (comparePeriod === 'monthly') {
      for (let i = 3; i >= 0; i -= 1) {
        let currMs = 0;
        let prevMs = 0;
        for (let j = 0; j < 7; j += 1) {
          const d1 = shiftLogicalDate(todayStr, -(i * 7 + j));
          currMs += dataMap[d1.toISOString().split('T')[0]] || 0;
          const d2 = shiftLogicalDate(todayStr, -(i * 7 + j) - compareOffset * 28);
          prevMs += dataMap[d2.toISOString().split('T')[0]] || 0;
        }
        maxChartMs = Math.max(maxChartMs, currMs, prevMs);
        barChartData.push({ label: `W${4 - i}`, currMs, prevMs });
      }
    } else {
      const baseYear = todayUtc.getUTCFullYear();
      const baseMonth = todayUtc.getUTCMonth();
      for (let i = 5; i >= 0; i -= 1) {
        const d1 = new Date(Date.UTC(baseYear, baseMonth - i, 1));
        const monthLabel = d1.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
        let currMs = 0;
        let prevMs = 0;
        const year = d1.getUTCFullYear();
        const month = d1.getUTCMonth();
        const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        for (let dayNum = 1; dayNum <= daysInMonth; dayNum += 1) {
          const dateStr = new Date(Date.UTC(year, month, dayNum)).toISOString().split('T')[0];
          currMs += dataMap[dateStr] || 0;
          const prevDateStr = new Date(Date.UTC(year - compareOffset, month, dayNum))
            .toISOString()
            .split('T')[0];
          prevMs += dataMap[prevDateStr] || 0;
        }
        maxChartMs = Math.max(maxChartMs, currMs, prevMs);
        barChartData.push({ label: monthLabel, currMs, prevMs });
      }
    }

    // Period-scoped tag distribution
    const periodTagSum = {};
    const periodDays = comparePeriod === 'weekly' ? 7 : comparePeriod === 'monthly' ? 28 : 365;
    for (let i = 0; i < periodDays; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      const dayData = dayByDate.get(dateStr);
      if (dayData && dayData.tags) {
        for (const [tag, duration] of Object.entries(dayData.tags)) {
          periodTagSum[tag] = (periodTagSum[tag] || 0) + duration;
        }
      }
    }
    const periodTagTotal = Object.values(periodTagSum).reduce((a, b) => a + b, 0);
    const sortedTags = Object.entries(periodTagSum).sort((a, b) => b[1] - a[1]);
    const topTags = sortedTags.slice(0, 5).map(([name, ms]) => ({
      name,
      percent: Math.round((ms / Math.max(1, periodTagTotal)) * 100),
      color: TAG_COLORS[name] || '#c8c6c5',
    }));

    let currentStreak = 0;
    for (let i = 0; i < 365; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      const ms = dataMap[dateStr] || 0;
      if (i === 0 && ms < STREAK_THRESHOLD_MS) continue;
      if (ms >= STREAK_THRESHOLD_MS) currentStreak += 1;
      else if (i > 0) break;
    }

    let longestStreak = 0;
    let tempStreak = 0;
    for (let i = 364; i >= 0; i -= 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      const ms = dataMap[dateStr] || 0;
      if (ms >= STREAK_THRESHOLD_MS) {
        tempStreak += 1;
        if (tempStreak > longestStreak) longestStreak = tempStreak;
      } else {
        tempStreak = 0;
      }
    }
    if (currentStreak > longestStreak) longestStreak = currentStreak;

    let activeDaysLast30 = 0;
    for (let i = 0; i < 30; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      if ((dataMap[dateStr] || 0) > 0) activeDaysLast30 += 1;
    }
    const consistency = Math.round((activeDaysLast30 / 30) * 100);

    let actualThisWeekMs = 0;
    for (let i = 0; i < 7; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      actualThisWeekMs += dataMap[dateStr] || 0;
    }
    const actualThisWeekHours = Number((actualThisWeekMs / 3600000).toFixed(1));
    const weeklyProgressPercent = Math.min(100, Math.round((actualThisWeekHours / 72) * 100));

    return {
      thisWeekHours,
      lastWeekHours,
      dailyAverage,
      percentChange,
      totalAllTimeHours,
      bestDayStr,
      bestDayHours: (bestDayMs / 3600000).toFixed(1),
      heatmapDays,
      barChartData,
      maxChartMs,
      topTags,
      currentStreak,
      longestStreak,
      consistency,
      actualThisWeekHours,
      weeklyProgressPercent,
    };
  }, [fetchedData, comparePeriod, compareOffset]);

  useEffect(() => {
    if (heatmapScrollRef.current) {
      heatmapScrollRef.current.scrollLeft = heatmapScrollRef.current.scrollWidth;
    }
  }, [stats]);

  const suggestionKey = `${scopeKey}:${comparePeriod}:${refreshTick}`;
  const localSuggestionText = useMemo(
    () => buildLocalCoachingSuggestion(stats, comparePeriod),
    [stats, comparePeriod]
  );

  // Fetch Gemini suggestion ONLY in cloud mode when signed in and cloud stats succeeded
  useEffect(() => {
    if (storageMode !== STORAGE_MODES.CLOUD || !user || isFallback || !stats || !fetchedData) {
      return undefined;
    }

    let cancelled = false;
    let activeTimeout = null;
    const today = getLogicalDateStr();
    const cacheKey = `aiSuggestionCache_${user.id || 'user'}_${comparePeriod}`;

    const runSuggestion = async () => {
      try {
        const cached = localStorage.getItem(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && parsed.date === today && parsed.suggestion) {
            if (!cancelled) {
              setCloudSuggestionState({
                key: suggestionKey,
                text: parsed.suggestion,
                source: 'Gemini',
                loading: false,
              });
            }
            return;
          }
        }
      } catch {
        // Ignore invalid cached JSON
      }

      if (!cancelled) {
        setCloudSuggestionState({
          key: suggestionKey,
          text: null,
          source: null,
          loading: true,
        });
      }

      const summary = [
        `Period: ${comparePeriod}`,
        `This period: ${stats.thisWeekHours}h, Last period: ${stats.lastWeekHours}h (${
          stats.percentChange >= 0 ? '+' : ''
        }${stats.percentChange}%)`,
        `Daily average: ${stats.dailyAverage}h`,
        `Current streak: ${stats.currentStreak} days, Longest: ${stats.longestStreak} days`,
        `Consistency (30-day): ${stats.consistency}%`,
        `Best day: ${stats.bestDayStr} (${stats.bestDayHours}h)`,
        `Tag distribution: ${
          stats.topTags.map((t) => `${t.name} ${t.percent}%`).join(', ') || 'No tags'
        }`,
        `Total all-time: ${stats.totalAllTimeHours}h`,
        `Weekly goal progress: ${stats.actualThisWeekHours}h / 72h`,
      ].join('\n');

      try {
        activeTimeout = createCancellableTimeout(
          convex.action(api.suggestions.generateSuggestion, { statsSummary: summary }),
          SUGGESTION_TIMEOUT_MS,
          'AI suggestion'
        );
        const result = await activeTimeout.promise;
        const text = result?.suggestion?.trim();
        if (!text) {
          throw new Error('Empty AI suggestion');
        }
        try {
          localStorage.setItem(
            cacheKey,
            JSON.stringify({
              date: today,
              suggestion: text,
            })
          );
        } catch {
          // Ignore localStorage quota issues
        }
        if (!cancelled) {
          setCloudSuggestionState({
            key: suggestionKey,
            text,
            source: 'Gemini',
            loading: false,
          });
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[StatsPage] AI suggestion failed, using local coaching insights:', err);
        setCloudSuggestionState({
          key: suggestionKey,
          text: buildLocalCoachingSuggestion(stats, comparePeriod),
          source: 'Local Insights',
          loading: false,
        });
      }
    };

    runSuggestion();

    return () => {
      cancelled = true;
      if (activeTimeout) {
        activeTimeout.cancel();
      }
    };
  }, [comparePeriod, convex, fetchedData, isFallback, stats, storageMode, suggestionKey, user]);

  const useCloudSuggestion =
    storageMode === STORAGE_MODES.CLOUD &&
    Boolean(user) &&
    !isFallback &&
    cloudSuggestionState.key === suggestionKey;

  const suggestionLoading = useCloudSuggestion ? cloudSuggestionState.loading : false;
  const aiSuggestion = useCloudSuggestion
    ? cloudSuggestionState.text || localSuggestionText
    : localSuggestionText;
  const suggestionBadge = useCloudSuggestion
    ? cloudSuggestionState.source || 'Gemini'
    : 'Local Insights';

  const handleRefresh = () => {
    if (storageMode !== STORAGE_MODES.CLOUD || !user || isRefreshing) return;
    setIsRefreshing(true);
    setRefreshTick((t) => t + 1);
  };

  const handleExport = (period) => {
    generateFocusReport(period, fetchedData || [], user?.fullName || user?.firstName || 'Local Focus');
    setIsExportMenuOpen(false);
  };

  const handleBackupJson = () => {
    try {
      const jsonStr = exportLocalStatsJson(fetchedData || []);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `focus10010-backup-${getLogicalDateStr()}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setFeedback({ type: 'success', text: 'Backup JSON downloaded.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Failed to generate backup JSON.',
      });
    } finally {
      setIsExportMenuOpen(false);
    }
  };

  const handleTriggerImport = () => {
    setIsExportMenuOpen(false);
    fileInputRef.current?.click();
  };

  const handleImportFileChange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const { importedCount } = await importLocalStatsJson(text, { mode: 'merge' });
      const dayLabel = importedCount === 1 ? 'day' : 'days';

      if (storageMode === STORAGE_MODES.CLOUD && user && importedCount > 0) {
        try {
          const cloudEntries = extractEntriesForCloudImport(text);
          for (let i = 0; i < cloudEntries.length; i += IMPORT_BATCH_CHUNK_SIZE) {
            const chunk = cloudEntries.slice(i, i + IMPORT_BATCH_CHUNK_SIZE);
            const batchRequest = createCancellableTimeout(
              convex.mutation(api.stats.importStatsBatch, { entries: chunk }),
              IMPORT_MUTATION_TIMEOUT_MS,
              'Cloud batch import'
            );
            await batchRequest.promise;
          }
          upsertCloudStatsCache(userIdentityKey, cloudEntries, { overwriteExisting: true });
          setRefreshTick((t) => t + 1);
          setFeedback({
            type: 'success',
            text: `Imported ${importedCount} ${dayLabel} and synced to cloud.`,
          });
        } catch (cloudErr) {
          console.warn('[StatsPage] Cloud batch import failed after local import:', cloudErr);
          const localRows = await getAllLocalStats().catch(() => []);
          setDataState({
            key: scopeKey,
            records: Array.isArray(localRows) ? localRows : [],
            isFallback: true,
            fallbackNotice: 'Cloud sync unavailable — showing local stats.',
          });
          setFeedback({
            type: 'success',
            text: `Imported ${importedCount} ${dayLabel} locally (cloud sync skipped).`,
          });
        }
      } else {
        setFeedback({
          type: 'success',
          text: `Imported ${importedCount} ${dayLabel}.`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Failed to import JSON backup.',
      });
    }
  };

  const getHeatmapClass = (ms) => {
    if (ms >= 10800000) return 'bg-primary-fixed box-glow';
    if (ms >= 3600000) return 'bg-primary-fixed/60 border border-primary-fixed/80';
    if (ms > 0) return 'bg-primary-fixed/30 border border-primary-fixed/50';
    return 'bg-surface-container-high border border-outline-variant';
  };

  if (storageMode === STORAGE_MODES.CLOUD && isClerkLoading) {
    return (
      <div className="fixed inset-0 bg-background text-primary-fixed flex flex-col items-center justify-center z-[100]">
        <div className="w-10 h-10 border-4 border-primary-fixed border-t-transparent rounded-full animate-spin mb-4"></div>
        Loading Analytics...
      </div>
    );
  }

  if (storageMode === STORAGE_MODES.CLOUD && !user) {
    return (
      <div className="stats-page-container fixed inset-0 overflow-y-auto z-[100] bg-background text-on-surface flex items-center justify-center p-6">
        <div className="ambient-bg fixed inset-0 pointer-events-none z-[-1]">
          <div className="blur-orb orb-yellow"></div>
          <div className="blur-orb orb-purple"></div>
        </div>
        <div className="stats-glass-panel rounded-[24px] p-8 max-w-md w-full text-center flex flex-col items-center gap-5">
          <span className="material-symbols-outlined text-4xl text-primary-fixed">cloud_lock</span>
          <h2 className="font-s-headline-lg text-2xl text-primary text-glow">Cloud Analytics</h2>
          <p className="font-s-body-md text-sm text-on-surface-variant leading-relaxed">
            Sign in or switch to Local Storage mode in Settings to view your focus analytics.
          </p>
          <button
            type="button"
            onClick={() => navigate('/')}
            className="px-5 py-2.5 rounded-full bg-primary-fixed text-on-primary-fixed font-bold text-sm hover:opacity-90 transition-opacity flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-[18px]">arrow_back</span>
            Back to Timer
          </button>
        </div>
      </div>
    );
  }

  if (!stats) {
    return (
      <div className="fixed inset-0 bg-background text-primary-fixed flex flex-col items-center justify-center z-[100]">
        <div className="w-10 h-10 border-4 border-primary-fixed border-t-transparent rounded-full animate-spin mb-4"></div>
        Loading Analytics...
      </div>
    );
  }

  return (
    <div className="stats-page-container fixed inset-0 overflow-y-auto z-[100] bg-background text-on-surface font-s-body-md pb-8">
      <div className="ambient-bg fixed inset-0 pointer-events-none z-[-1]">
        <div className="blur-orb orb-yellow"></div>
        <div className="blur-orb orb-purple"></div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.jsonl,application/json"
        onChange={handleImportFileChange}
        className="hidden"
        aria-label="Import focus stats JSON"
      />

      <main className="pt-5 px-6 md:px-8 w-full max-w-[1100px] mx-auto flex flex-col gap-5 pb-8">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-6 fade-in-stagger delay-1 relative z-50">
          <div className="flex items-center gap-3 flex-wrap">
            <button
              type="button"
              onClick={() => navigate('/')}
              aria-label="Back to Timer"
              className="text-on-surface-variant hover:text-primary-fixed transition-colors p-2 rounded-full bg-surface-container-high border border-outline-variant"
            >
              <span className="material-symbols-outlined text-[20px]">arrow_back</span>
            </button>
            <h2 className="font-s-headline-lg text-s-headline-lg-mobile md:text-s-headline-lg text-primary text-glow">
              Analytics Engine
            </h2>
            <span className="text-[11px] px-2.5 py-1 rounded-full bg-surface-container-high border border-outline-variant text-on-surface-variant">
              {storageMode === STORAGE_MODES.LOCAL || isFallback ? 'Local Storage' : 'Cloud Sync'}
            </span>
          </div>

          <div className="flex items-center gap-3 flex-wrap relative">
            <div className="flex bg-surface-container-high rounded-full p-1 border border-outline-variant font-s-label-sm text-s-label-sm">
              <button
                onClick={() => {
                  setComparePeriod('weekly');
                  setCompareOffset(1);
                }}
                className={`px-5 py-2 rounded-full transition-all ${
                  comparePeriod === 'weekly'
                    ? 'bg-primary-fixed text-on-primary-fixed font-bold shadow-md'
                    : 'text-on-surface-variant hover:text-primary-fixed'
                }`}
              >
                Weekly
              </button>
              <button
                onClick={() => {
                  setComparePeriod('monthly');
                  setCompareOffset(1);
                }}
                className={`px-5 py-2 rounded-full transition-all ${
                  comparePeriod === 'monthly'
                    ? 'bg-primary-fixed text-on-primary-fixed font-bold shadow-md'
                    : 'text-on-surface-variant hover:text-primary-fixed'
                }`}
              >
                Monthly
              </button>
              <button
                onClick={() => {
                  setComparePeriod('allTime');
                  setCompareOffset(1);
                }}
                className={`px-5 py-2 rounded-full transition-all ${
                  comparePeriod === 'allTime'
                    ? 'bg-primary-fixed text-on-primary-fixed font-bold shadow-md'
                    : 'text-on-surface-variant hover:text-primary-fixed'
                }`}
              >
                All Time
              </button>
            </div>

            {storageMode === STORAGE_MODES.CLOUD && user && (
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing}
                title="Refresh cloud analytics"
                aria-label="Refresh cloud analytics"
                className="flex items-center justify-center bg-surface-container-high hover:bg-surface-container-highest border border-outline-variant text-on-surface p-2.5 rounded-full transition-all disabled:opacity-50"
              >
                <span
                  className={`material-symbols-outlined text-[18px] ${
                    isRefreshing ? 'animate-spin' : ''
                  }`}
                >
                  refresh
                </span>
              </button>
            )}

            <div className="relative" ref={exportMenuRef}>
              <button
                type="button"
                onClick={() => setIsExportMenuOpen((prev) => !prev)}
                className="flex items-center gap-2 bg-surface-container-high hover:bg-surface-container-highest border border-outline-variant text-on-surface px-4 py-2 rounded-full transition-all font-s-label-sm text-sm"
              >
                <span className="material-symbols-outlined text-[18px]">download</span>
                Export
              </button>
              {isExportMenuOpen && (
                <div className="absolute top-full right-0 mt-2 w-48 bg-surface-container-highest border border-outline-variant rounded-xl shadow-xl overflow-hidden z-[200] flex flex-col font-s-label-sm text-sm">
                  <button
                    type="button"
                    onClick={() => handleExport('weekly')}
                    className="px-4 py-3 text-left hover:bg-white/5 text-on-surface transition-colors"
                  >
                    Current Week
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('monthly')}
                    className="px-4 py-3 text-left hover:bg-white/5 text-on-surface transition-colors border-t border-outline-variant/30"
                  >
                    Current Month
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('allTime')}
                    className="px-4 py-3 text-left hover:bg-white/5 text-on-surface transition-colors border-t border-outline-variant/30"
                  >
                    All Time
                  </button>
                  <button
                    type="button"
                    onClick={handleBackupJson}
                    className="px-4 py-3 text-left hover:bg-white/5 text-primary-fixed transition-colors border-t border-outline-variant flex items-center gap-2"
                  >
                    <span className="material-symbols-outlined text-[16px]">data_object</span>
                    Backup JSON
                  </button>
                  <button
                    type="button"
                    onClick={handleTriggerImport}
                    className="px-4 py-3 text-left hover:bg-white/5 text-on-surface transition-colors border-t border-outline-variant/30 flex items-center gap-2"
                  >
                    <span className="material-symbols-outlined text-[16px]">upload_file</span>
                    Import JSON
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {fallbackNotice && (
          <div className="px-4 py-2.5 rounded-xl bg-amber-500/10 border border-amber-400/25 text-amber-200 text-xs flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">cloud_off</span>
            <span>{fallbackNotice}</span>
          </div>
        )}

        {feedback && (
          <div
            className={`px-4 py-2.5 rounded-xl text-xs flex items-center justify-between gap-3 border ${
              feedback.type === 'error'
                ? 'bg-red-500/10 border-red-400/30 text-red-200'
                : 'bg-primary-fixed/10 border-primary-fixed/30 text-primary-fixed'
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px]">
                {feedback.type === 'error' ? 'error' : 'check_circle'}
              </span>
              <span>{feedback.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Dismiss notification"
              className="opacity-70 hover:opacity-100"
            >
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          </div>
        )}

        {/* TOP STATS GRID */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-6 md:gap-8">
          <div className="stats-glass-panel rounded-[24px] p-5 md:p-6 relative overflow-hidden fade-in-stagger delay-1 flex flex-col justify-between min-h-[150px]">
            <div className="absolute top-0 left-0 w-full h-[2px] bg-primary-fixed opacity-50"></div>
            <div className="font-s-label-sm text-[11px] text-on-surface-variant mb-2">
              Total Focus Hours
            </div>
            <div className="font-s-display-lg text-3xl md:text-4xl text-primary-fixed tabular-nums number-counter my-auto">
              {stats.totalAllTimeHours}
            </div>
            <div className="mt-4 font-s-label-sm text-[11px] text-outline flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-primary-fixed box-glow inline-block"></span>{' '}
              Active Cycle
            </div>
          </div>

          <div className="stats-glass-panel rounded-[24px] p-5 md:p-6 relative overflow-hidden fade-in-stagger delay-2 flex flex-col justify-between min-h-[150px]">
            <div className="absolute top-0 left-0 w-full h-[2px] bg-primary-fixed opacity-50"></div>
            <div className="font-s-label-sm text-[11px] text-on-surface-variant mb-2">
              Daily Average
            </div>
            <div className="font-s-display-lg text-3xl md:text-4xl text-primary tabular-nums my-auto">
              <span className="number-counter">{stats.dailyAverage}</span>h
            </div>
            <div className="mt-4 font-s-label-sm text-[11px] text-outline">Target: 3.0h</div>
          </div>

          <div className="stats-glass-panel rounded-[24px] p-5 md:p-6 relative overflow-hidden fade-in-stagger delay-3 flex flex-col justify-between min-h-[150px]">
            <div className="absolute top-0 left-0 w-full h-[2px] bg-primary-fixed opacity-50"></div>
            <div className="font-s-label-sm text-[11px] text-on-surface-variant mb-2">
              vs Last Period
            </div>
            <div className="font-s-display-lg text-3xl md:text-4xl text-primary tabular-nums flex items-center my-auto">
              <span
                className={`material-symbols-outlined ${
                  stats.percentChange >= 0 ? 'text-primary-fixed' : 'text-red-400'
                } mr-1 text-2xl`}
                data-icon={stats.percentChange >= 0 ? 'trending_up' : 'trending_down'}
              >
                {stats.percentChange >= 0 ? 'trending_up' : 'trending_down'}
              </span>
              {stats.percentChange >= 0 ? '+' : ''}
              <span className="number-counter">{stats.percentChange}</span>%
            </div>
            <div className="mt-4 font-s-label-sm text-[11px] text-outline">
              {stats.percentChange >= 0 ? 'Trajectory Positive' : 'Below Prior Period'}
            </div>
          </div>

          <div className="stats-glass-panel rounded-[24px] p-5 md:p-6 relative overflow-hidden fade-in-stagger delay-4 flex flex-col justify-between min-h-[150px]">
            <div className="absolute top-0 left-0 w-full h-[2px] bg-primary-fixed opacity-50"></div>
            <div className="font-s-label-sm text-[11px] text-on-surface-variant mb-2">
              Peak Performance
            </div>
            <div className="font-s-headline-lg text-2xl md:text-3xl text-primary my-auto">
              {stats.bestDayStr}
            </div>
            <div className="mt-4 font-s-body-md text-xs tabular-nums text-primary-fixed">
              {stats.bestDayHours}h logged
            </div>
          </div>
        </div>

        {/* FOCUS DISTRIBUTION CHART */}
        <div className="stats-glass-panel rounded-[24px] p-8 flex flex-col gap-8 fade-in-stagger delay-2">
          <div className="flex justify-between items-center w-full flex-wrap gap-4">
            <h3 className="font-s-headline-lg text-2xl text-primary">Focus Distribution</h3>
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2 bg-surface-container-high rounded-full px-3 py-1 text-sm text-on-surface-variant border border-outline-variant">
                <select
                  className="bg-transparent outline-none cursor-pointer text-on-surface appearance-none"
                  value={comparePeriod}
                  onChange={(e) => {
                    setComparePeriod(e.target.value);
                    setCompareOffset(1);
                  }}
                >
                  <option className="bg-surface" value="weekly">
                    Weekly
                  </option>
                  <option className="bg-surface" value="monthly">
                    Monthly
                  </option>
                  <option className="bg-surface" value="allTime">
                    All Time
                  </option>
                </select>
                <div className="flex items-center gap-2 border-l border-outline-variant pl-3 ml-1">
                  <button
                    onClick={() => setCompareOffset((o) => o + 1)}
                    className="hover:text-primary transition-colors flex items-center justify-center"
                  >
                    <span className="material-symbols-outlined text-[18px]">chevron_left</span>
                  </button>
                  <span className="text-xs w-20 text-center font-mono">
                    {compareOffset}{' '}
                    {comparePeriod === 'weekly'
                      ? 'wk'
                      : comparePeriod === 'monthly'
                        ? 'mo'
                        : 'yr'}{' '}
                    ago
                  </span>
                  <button
                    onClick={() => setCompareOffset((o) => Math.max(1, o - 1))}
                    disabled={compareOffset <= 1}
                    className="hover:text-primary transition-colors disabled:opacity-30 flex items-center justify-center"
                  >
                    <span className="material-symbols-outlined text-[18px]">chevron_right</span>
                  </button>
                </div>
              </div>
              <div className="font-s-label-sm text-s-label-sm flex gap-6 text-on-surface-variant hidden md:flex">
                <span className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-sm bg-primary-fixed inline-block box-glow"></span>{' '}
                  Current
                </span>
                <span className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-sm bg-surface-container-high border border-outline-variant inline-block"></span>{' '}
                  Previous
                </span>
              </div>
            </div>
          </div>
          <div className="h-[300px] w-full flex items-end justify-between pt-8 pb-4 relative border-b border-outline-variant">
            <div className="absolute left-0 top-0 h-full flex flex-col justify-between text-outline font-s-label-sm text-sm pb-8">
              <span>{Math.round(stats.maxChartMs / 3600000)}h</span>
              <span>{Math.round((stats.maxChartMs * 0.75) / 3600000)}h</span>
              <span>{Math.round((stats.maxChartMs * 0.5) / 3600000)}h</span>
              <span>{Math.round((stats.maxChartMs * 0.25) / 3600000)}h</span>
              <span>0h</span>
            </div>
            <div className="ml-12 w-full h-full flex items-end justify-around">
              {stats.barChartData.map((data, i) => {
                const prevHeight = Math.max(
                  2,
                  Math.round((data.prevMs / stats.maxChartMs) * 100) || 0
                );
                const currHeight = Math.max(
                  2,
                  Math.round((data.currMs / stats.maxChartMs) * 100) || 0
                );
                return (
                  <div key={i} className="flex flex-col items-center gap-3 w-16 group relative">
                    <div className="w-full flex items-end justify-center gap-2 h-[260px]">
                      <div
                        className="w-4 bg-surface-container-high border border-outline-variant rounded-t-sm transition-all"
                        style={{ height: `${prevHeight}%` }}
                      ></div>
                      <div
                        className="w-4 bg-primary-fixed rounded-t-sm box-glow bar-grow"
                        style={{ height: `${currHeight}%`, animationDelay: `0.${i + 1}s` }}
                      ></div>
                    </div>
                    <span className="font-s-label-sm text-sm text-outline group-hover:text-primary-fixed transition-colors">
                      {data.label}
                    </span>
                    <div className="absolute bottom-full mb-2 opacity-0 group-hover:opacity-100 transition-opacity bg-surface-container-highest border border-outline-variant px-3 py-2 rounded text-xs whitespace-nowrap z-10 shadow-xl pointer-events-none text-on-surface">
                      <div className="flex gap-4">
                        <span className="text-primary-fixed">Current:</span>{' '}
                        <span>{(data.currMs / 3600000).toFixed(1)}h</span>
                      </div>
                      <div className="flex gap-4">
                        <span className="text-on-surface-variant">Previous:</span>{' '}
                        <span>{(data.prevMs / 3600000).toFixed(1)}h</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* MIDDLE TWO PANELS */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8 fade-in-stagger delay-3">
          {/* STREAKS */}
          <div className="stats-glass-panel rounded-[24px] p-8 flex flex-col md:flex-row items-center justify-between gap-8">
            <div className="flex flex-col gap-6 w-full">
              <div className="flex items-center justify-between p-5 border border-outline-variant rounded-xl bg-surface-container-highest/30">
                <div className="flex items-center gap-4">
                  <span
                    className="material-symbols-outlined text-primary-fixed bg-primary-fixed/10 p-3 rounded-full text-2xl"
                    data-icon="local_fire_department"
                  >
                    local_fire_department
                  </span>
                  <div>
                    <div className="font-s-label-sm text-sm text-on-surface-variant mb-1">
                      Current Streak
                    </div>
                    <div className="font-s-headline-lg text-2xl text-primary tabular-nums">
                      {stats.currentStreak} {stats.currentStreak === 1 ? 'Day' : 'Days'}
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between p-5 border border-outline-variant rounded-xl bg-surface-container-highest/30">
                <div className="flex items-center gap-4">
                  <span
                    className="material-symbols-outlined text-tertiary-fixed bg-tertiary-fixed/10 p-3 rounded-full text-2xl"
                    data-icon="emoji_events"
                  >
                    emoji_events
                  </span>
                  <div>
                    <div className="font-s-label-sm text-sm text-on-surface-variant mb-1">
                      Longest Streak
                    </div>
                    <div className="font-s-headline-lg text-2xl text-primary tabular-nums">
                      {stats.longestStreak} {stats.longestStreak === 1 ? 'Day' : 'Days'}
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div className="relative w-[140px] h-[140px] flex-shrink-0 flex items-center justify-center">
              <svg className="absolute inset-0 w-full h-full -rotate-90" viewBox="0 0 140 140">
                <circle cx="70" cy="70" fill="none" r="62" stroke="#333333" strokeWidth="10"></circle>
                <circle
                  className="box-glow"
                  cx="70"
                  cy="70"
                  fill="none"
                  r="62"
                  stroke="#FFEE00"
                  strokeDasharray="389.5"
                  strokeDashoffset={389.5 * (1 - (stats.consistency || 0) / 100)}
                  strokeLinecap="round"
                  strokeWidth="10"
                  style={{ transition: 'stroke-dashoffset 1s ease-in-out' }}
                ></circle>
              </svg>
              <div className="text-center z-10">
                <div className="font-s-headline-lg text-2xl text-primary-fixed tabular-nums">
                  {stats.consistency}%
                </div>
                <div className="font-s-label-sm text-xs text-on-surface-variant mt-1">
                  Consistency
                </div>
              </div>
            </div>
          </div>

          {/* TAG DISTRIBUTION & SUGGESTION */}
          <div className="flex flex-col gap-6">
            <div className="stats-glass-panel rounded-[24px] p-8 flex-1 flex items-center justify-between">
              <div>
                <h3 className="font-s-headline-lg text-xl text-primary mb-5">Tag Distribution</h3>
                <ul className="font-s-label-sm text-sm text-outline space-y-3">
                  {stats.topTags.map((tag, i) => (
                    <li key={tag.name} className="flex items-center justify-between w-full gap-4">
                      <span className="flex items-center gap-3">
                        <span
                          className="w-3 h-3 rounded-sm"
                          style={{
                            backgroundColor: tag.color,
                            boxShadow: i === 0 ? `0 0 8px ${tag.color}` : 'none',
                          }}
                        ></span>{' '}
                        {tag.name}
                      </span>
                      <span className="tabular-nums text-on-surface">{tag.percent}%</span>
                    </li>
                  ))}
                  {stats.topTags.length === 0 && (
                    <li className="text-on-surface-variant">No tags used yet</li>
                  )}
                </ul>
              </div>
              <div className="w-28 h-28 rounded-full border-[6px] border-surface-container-high relative overflow-hidden flex-shrink-0">
                <div
                  className="absolute inset-0 rounded-full"
                  style={{
                    background: (() => {
                      if (stats.topTags.length === 0) return '#333333';
                      const gradientParts = [];
                      let cumulative = 0;
                      stats.topTags.forEach((tag) => {
                        const start = cumulative;
                        cumulative += tag.percent;
                        gradientParts.push(`${tag.color} ${start}% ${cumulative}%`);
                      });
                      if (cumulative < 100) {
                        gradientParts.push(`#333333 ${cumulative}% 100%`);
                      }
                      return `conic-gradient(${gradientParts.join(', ')})`;
                    })(),
                  }}
                ></div>
                <div className="absolute inset-2 bg-[#1A1A1A] rounded-full"></div>
              </div>
            </div>

            <div className="stats-glass-panel rounded-xl p-5 border-l-4 border-l-primary-fixed flex items-start gap-4 bg-primary-fixed/5">
              <span
                className="material-symbols-outlined text-primary-fixed mt-1 text-2xl"
                data-icon={suggestionLoading ? 'hourglass_top' : 'tips_and_updates'}
              >
                {suggestionLoading ? 'hourglass_top' : 'tips_and_updates'}
              </span>
              <div>
                <div className="font-s-label-sm text-sm text-primary-fixed mb-2 flex items-center gap-2">
                  AI Suggestion
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-primary-fixed/10 border border-primary-fixed/30 text-primary-fixed/70 font-normal">
                    {suggestionBadge}
                  </span>
                </div>
                <p className="font-s-body-md text-sm text-on-surface-variant leading-relaxed">
                  {suggestionLoading ? 'Analyzing your focus patterns...' : aiSuggestion}
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* HEATMAP */}
        <div className="stats-glass-panel rounded-[24px] p-8 fade-in-stagger delay-4">
          <div className="flex justify-between items-center mb-8 w-full">
            <h3 className="font-s-headline-lg text-xl text-primary">Activity Intensity</h3>
            <div className="font-s-label-sm text-sm flex gap-3 items-center text-on-surface-variant">
              Less
              <div className="w-4 h-4 rounded-sm bg-surface-container-high border border-outline-variant"></div>
              <div className="w-4 h-4 rounded-sm bg-primary-fixed/30 border border-primary-fixed/50"></div>
              <div className="w-4 h-4 rounded-sm bg-primary-fixed/60 border border-primary-fixed/80"></div>
              <div className="w-4 h-4 rounded-sm bg-primary-fixed box-glow"></div>
              More
            </div>
          </div>

          <div className="w-full overflow-x-auto pb-4 custom-scrollbar" ref={heatmapScrollRef}>
            <div className="grid grid-rows-7 gap-2 min-w-[700px] grid-flow-col" id="heatmap-container">
              {stats.heatmapDays.map((day) => (
                <div
                  key={day.date}
                  className={`w-5 h-5 rounded-sm transition-colors duration-300 ${getHeatmapClass(
                    day.totalMs
                  )} group relative cursor-pointer`}
                >
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-1.5 bg-surface-container-highest text-on-surface text-xs rounded border border-outline-variant whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10 shadow-xl">
                    {day.displayDate}: {(day.totalMs / 3600000).toFixed(1)}h
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </main>

      {/* RIGHT SIDE THERMOMETER GOAL */}
      <div className="fixed right-2 md:right-6 top-1/2 -translate-y-1/2 h-[300px] md:h-[400px] flex flex-col items-center justify-between z-50 bg-background/80 backdrop-blur-xl p-2 md:p-3 rounded-full border border-outline-variant/50 shadow-[0_0_20px_rgba(216,202,0,0.1)] group transition-all">
        <div className="font-s-label-sm text-[10px] font-bold text-on-surface-variant uppercase">
          72h
        </div>

        <div className="w-1.5 md:w-2.5 h-full my-3 bg-surface-container-highest rounded-full overflow-hidden border border-outline-variant/30 relative flex flex-col justify-end">
          <div
            className="w-full bg-primary-fixed rounded-full box-glow relative transition-all duration-1000"
            style={{ height: `${Math.min(100, stats.weeklyProgressPercent)}%` }}
          >
            <div
              className="absolute inset-0 bg-white/20 w-full h-full"
              style={{ animation: 'pulse 2s infinite' }}
            ></div>
          </div>
        </div>

        <div className="font-s-label-sm text-[10px] md:text-xs font-bold text-primary-fixed tabular-nums">
          {Math.round(stats.actualThisWeekHours)}h
        </div>

        <div className="absolute right-[120%] top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 pointer-events-none transition-opacity bg-surface-container-highest border border-outline-variant px-3 py-2 rounded-lg text-xs whitespace-nowrap shadow-xl flex flex-col items-end gap-1">
          <span className="text-on-surface font-medium font-s-label-sm">Weekly Goal</span>
          <span className="text-primary-fixed tabular-nums font-mono">
            {stats.actualThisWeekHours}h / 72h
          </span>
          <span className="text-on-surface-variant tabular-nums font-mono">
            {stats.weeklyProgressPercent}%
          </span>
        </div>
      </div>
    </div>
  );
}
