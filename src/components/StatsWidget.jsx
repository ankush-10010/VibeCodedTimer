import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { BarChart, Bar, XAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts';
import { getLogicalDateStr } from '../logic/Timer';
import { STORAGE_MODES, getStorageMode, subscribeStorageMode } from '../logic/Storage';
import { getAllLocalStats, subscribeLocalStats } from '../logic/localStatsDb';
import { fetchCloudStatsWithDeltaCache } from '../logic/cloudStatsCache';

const CLOUD_STATS_LIMIT = 90;
const CLOUD_QUERY_TIMEOUT_MS = 5000;
const PIE_COLORS = [
  'rgba(255, 238, 0, 0.8)',
  'rgba(0, 255, 170, 0.8)',
  'rgba(255, 100, 150, 0.8)',
  'rgba(100, 150, 255, 0.8)',
  'rgba(255, 150, 50, 0.8)',
];

function shiftLogicalDate(baseDateStr, deltaDays) {
  const [year, month, day] = baseDateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt;
}

function mergeTodayLiveProgress(records, todayStr, { dailyTotal, laps, tags }) {
  const list = Array.isArray(records) ? records.map((r) => ({ ...r })) : [];
  const liveTotal =
    typeof dailyTotal === 'number' && Number.isFinite(dailyTotal) && dailyTotal > 0 ? dailyTotal : 0;
  const hasLiveTags =
    tags &&
    typeof tags === 'object' &&
    Object.values(tags).some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const hasLiveLaps = Array.isArray(laps) && laps.length > 0;

  const todayIdx = list.findIndex((item) => item?.date === todayStr);
  if (todayIdx === -1 && liveTotal === 0 && !hasLiveTags && !hasLiveLaps) {
    return list;
  }

  const existing = todayIdx >= 0 ? list[todayIdx] : null;
  const mergedTotalMs = Math.max(existing?.totalMs || 0, liveTotal);

  const mergedTags = { ...(existing?.tags || {}) };
  if (tags && typeof tags === 'object') {
    for (const [tag, duration] of Object.entries(tags)) {
      if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0) {
        mergedTags[tag] = Math.max(mergedTags[tag] || 0, duration);
      }
    }
  }

  const existingLaps = Array.isArray(existing?.laps) ? existing.laps : [];
  const mergedLaps =
    Array.isArray(laps) && laps.length > existingLaps.length ? [...laps] : [...existingLaps];

  const mergedRecord = {
    ...(existing || {}),
    date: todayStr,
    totalMs: mergedTotalMs,
    laps: mergedLaps,
    tags: mergedTags,
  };

  if (todayIdx >= 0) {
    list[todayIdx] = mergedRecord;
  } else {
    list.unshift(mergedRecord);
  }
  return list;
}

function CustomTooltip({ active, payload, label }) {
  if (active && payload && payload.length) {
    return (
      <div className="glass-panel p-2 rounded text-xs border border-white/10 shadow-xl">
        <p className="text-on-surface-variant mb-1">{label}</p>
        <p className="text-primary font-bold">{payload[0].value}h</p>
      </div>
    );
  }
  return null;
}

export default function StatsWidget({
  onClose,
  user,
  storageMode: propStorageMode,
  dailyTotal = 0,
  laps,
  tags,
}) {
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

  const [dataState, setDataState] = useState({
    key: '',
    records: null,
    fallbackNotice: null,
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [viewMode, setViewMode] = useState('heatmap'); // 'heatmap' or 'graph'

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
              fallbackNotice: null,
            });
          }
        } catch (err) {
          console.warn('[StatsWidget] Local stats load failed:', err);
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: [],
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
            fallbackNotice: null,
          });
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[StatsWidget] Cloud query failed, falling back to cached/local stats:', err);
        if (request.cachedRecords.length > 0) {
          setDataState({
            key: scopeKey,
            records: request.cachedRecords,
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
              fallbackNotice: 'Cloud sync unavailable — showing local stats.',
            });
          }
        } catch {
          if (!cancelled) {
            setDataState({
              key: scopeKey,
              records: [],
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

  const handleRefresh = () => {
    if (storageMode !== STORAGE_MODES.CLOUD || !user || isRefreshing) return;
    setIsRefreshing(true);
    setRefreshTick((t) => t + 1);
  };

  const activeRecords = dataState.key === scopeKey ? dataState.records : null;
  const fallbackNotice = dataState.key === scopeKey ? dataState.fallbackNotice : null;
  const loading = !(storageMode === STORAGE_MODES.CLOUD && !user) && activeRecords === null;

  const stats = useMemo(() => {
    if (!activeRecords) return null;

    const todayStr = getLogicalDateStr();
    const mergedRecords = mergeTodayLiveProgress(activeRecords, todayStr, {
      dailyTotal,
      laps,
      tags,
    });

    const dataMap = {};
    const tagSum = {};
    mergedRecords.forEach((d) => {
      if (!d?.date) return;
      dataMap[d.date] = Math.max(dataMap[d.date] || 0, d.totalMs || 0);
      if (d.tags) {
        for (const [tag, duration] of Object.entries(d.tags)) {
          tagSum[tag] = (tagSum[tag] || 0) + duration;
        }
      }
    });

    let thisWeekMs = 0;
    for (let i = 0; i < 7; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      thisWeekMs += dataMap[dateStr] || 0;
    }

    let lastWeekMs = 0;
    for (let i = 7; i < 14; i += 1) {
      const dateStr = shiftLogicalDate(todayStr, -i).toISOString().split('T')[0];
      lastWeekMs += dataMap[dateStr] || 0;
    }

    const thisWeekHours = (thisWeekMs / 3600000).toFixed(1);
    const lastWeekHours = (lastWeekMs / 3600000).toFixed(1);

    let percentChange = 0;
    if (lastWeekMs > 0) {
      percentChange = Math.round(((thisWeekMs - lastWeekMs) / lastWeekMs) * 100);
    } else if (thisWeekMs > 0) {
      percentChange = 100;
    }

    const heatmapDays = [];
    for (let i = 89; i >= 0; i -= 1) {
      const d = shiftLogicalDate(todayStr, -i);
      const dateStr = d.toISOString().split('T')[0];
      heatmapDays.push({
        date: dateStr,
        displayDate: d.toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC',
        }),
        totalMs: dataMap[dateStr] || 0,
      });
    }

    const barChartData = [];
    for (let i = 6; i >= 0; i -= 1) {
      const d = shiftLogicalDate(todayStr, -i);
      const dateStr = d.toISOString().split('T')[0];
      const ms = dataMap[dateStr] || 0;
      barChartData.push({
        dateStr,
        displayDate: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
        hours: parseFloat((ms / 3600000).toFixed(2)),
      });
    }

    const pieChartData = Object.keys(tagSum)
      .map((tag) => ({
        name: tag,
        value: parseFloat((tagSum[tag] / 3600000).toFixed(2)),
      }))
      .filter((d) => d.value > 0);

    return {
      thisWeekHours,
      lastWeekHours,
      percentChange,
      heatmapDays,
      barChartData,
      pieChartData,
    };
  }, [activeRecords, dailyTotal, laps, tags]);

  const getIntensityClass = (totalMs) => {
    if (totalMs === 0) return 'bg-white/10';
    if (totalMs < 3600000) return 'bg-primary/30'; // < 1h
    if (totalMs < 10800000) return 'bg-primary/60'; // < 3h
    return 'bg-primary'; // >= 3h
  };

  const formatTime = (ms) => {
    const totalMins = Math.round(ms / 60000);
    const h = Math.floor(totalMins / 60);
    const m = totalMins % 60;
    if (h === 0 && m === 0) return '0m';
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  };

  return (
    <div className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[420px] max-w-[92vw] max-h-[80vh] overflow-y-auto no-scrollbar glass-panel rounded-2xl p-6 shadow-2xl animate-fade-in border border-white/20 z-[100] flex flex-col">
      <div className="flex justify-between items-center mb-6 gap-2">
        <div className="flex items-center gap-2">
          <h3 className="font-h2 text-lg text-primary">Focus Stats</h3>
          {storageMode === STORAGE_MODES.LOCAL && (
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/10 text-on-surface-variant border border-white/10">
              Local
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {storageMode === STORAGE_MODES.CLOUD && user && (
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing}
              title="Refresh cloud stats"
              aria-label="Refresh cloud stats"
              className="text-on-surface-variant hover:text-primary transition-colors p-1.5 rounded-full hover:bg-white/10 disabled:opacity-50"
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
          <div className="flex bg-surface-container-highest/50 rounded-full p-1 border border-white/5">
            <button
              onClick={() => setViewMode('heatmap')}
              className={`px-3 py-1 text-xs rounded-full transition-colors ${
                viewMode === 'heatmap'
                  ? 'bg-white/20 text-primary font-semibold'
                  : 'text-on-surface-variant hover:text-primary'
              }`}
            >
              Heatmap
            </button>
            <button
              onClick={() => setViewMode('graph')}
              className={`px-3 py-1 text-xs rounded-full transition-colors ${
                viewMode === 'graph'
                  ? 'bg-white/20 text-primary font-semibold'
                  : 'text-on-surface-variant hover:text-primary'
              }`}
            >
              Graph
            </button>
          </div>
          <button
            onClick={onClose}
            className="text-on-surface-variant hover:text-primary transition-colors"
            aria-label="Close stats widget"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
      </div>

      {fallbackNotice && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-400/20 text-amber-200 text-xs flex items-center gap-2">
          <span className="material-symbols-outlined text-sm">cloud_off</span>
          <span>{fallbackNotice}</span>
        </div>
      )}

      {storageMode === STORAGE_MODES.CLOUD && !user ? (
        <div className="flex-grow flex items-center justify-center text-center text-on-surface-variant text-sm py-10 px-4">
          Please login to view your cloud focus statistics, or switch to Local Storage mode in Settings.
        </div>
      ) : loading || !stats ? (
        <div className="flex-grow flex items-center justify-center text-primary py-10">
          Loading...
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/* Summary Cards */}
          <div className="grid grid-cols-2 gap-4">
            <div className="bg-surface/50 rounded-xl p-4 border border-white/10 flex flex-col items-center justify-center text-center">
              <div className="text-on-surface-variant text-xs mb-1 uppercase tracking-wider font-semibold">
                This Week
              </div>
              <div className="text-3xl font-bold text-on-surface">{stats.thisWeekHours}h</div>
              <div
                className={`text-xs mt-1 font-medium ${
                  stats.percentChange >= 0 ? 'text-green-400' : 'text-red-400'
                }`}
              >
                {stats.percentChange >= 0 ? '+' : ''}
                {stats.percentChange}% {stats.percentChange >= 0 ? '📈' : '📉'}
              </div>
            </div>
            <div className="bg-surface/50 rounded-xl p-4 border border-white/10 flex flex-col items-center justify-center text-center">
              <div className="text-on-surface-variant text-xs mb-1 uppercase tracking-wider font-semibold">
                Last Week
              </div>
              <div className="text-3xl font-bold text-on-surface">{stats.lastWeekHours}h</div>
            </div>
          </div>

          {viewMode === 'heatmap' ? (
            <div>
              <div className="text-on-surface-variant text-xs mb-3 uppercase tracking-wider font-semibold">
                Last 90 Days
              </div>
              <div className="flex justify-center">
                <div className="grid grid-rows-7 grid-flow-col gap-1.5 pb-2">
                  {stats.heatmapDays.map((day) => (
                    <div
                      key={day.date}
                      className={`w-3 h-3 rounded-sm ${getIntensityClass(
                        day.totalMs
                      )} group relative cursor-pointer hover:ring-2 hover:ring-white/50 transition-all`}
                    >
                      <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 bg-surface text-on-surface text-xs rounded border border-white/20 whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10 shadow-lg">
                        {day.displayDate}: {formatTime(day.totalMs)}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <div>
                <div className="text-on-surface-variant text-xs mb-3 uppercase tracking-wider font-semibold">
                  Last 7 Days
                </div>
                <div className="h-40 w-full mt-2">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={stats.barChartData}
                      margin={{ top: 10, right: 10, left: -20, bottom: 0 }}
                    >
                      <XAxis
                        dataKey="displayDate"
                        stroke="rgba(255,255,255,0.3)"
                        fontSize={11}
                        tickMargin={8}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        content={<CustomTooltip />}
                        cursor={{ fill: 'rgba(255,255,255,0.05)' }}
                      />
                      <Bar
                        dataKey="hours"
                        fill="rgba(255, 238, 0, 0.7)"
                        radius={[4, 4, 0, 0]}
                        barSize={20}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {stats.pieChartData.length > 0 && (
                <div>
                  <div className="text-on-surface-variant text-xs mb-3 uppercase tracking-wider font-semibold">
                    Time by Tag
                  </div>
                  <div className="h-40 w-full flex items-center justify-center">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={stats.pieChartData}
                          cx="50%"
                          cy="50%"
                          innerRadius={40}
                          outerRadius={60}
                          paddingAngle={2}
                          dataKey="value"
                          stroke="none"
                        >
                          {stats.pieChartData.map((entry, index) => (
                            <Cell
                              key={`cell-${index}`}
                              fill={PIE_COLORS[index % PIE_COLORS.length]}
                            />
                          ))}
                        </Pie>
                        <Tooltip content={<CustomTooltip />} />
                      </PieChart>
                    </ResponsiveContainer>
                    <div className="flex flex-col gap-2 ml-4">
                      {stats.pieChartData.map((entry, index) => (
                        <div key={entry.name} className="flex items-center gap-2 text-xs">
                          <span
                            className="w-3 h-3 rounded-full"
                            style={{ backgroundColor: PIE_COLORS[index % PIE_COLORS.length] }}
                          ></span>
                          <span className="text-on-surface-variant w-12 truncate">
                            {entry.name}
                          </span>
                          <span className="text-primary font-mono">{entry.value}h</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
