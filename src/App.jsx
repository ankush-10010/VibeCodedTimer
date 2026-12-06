import React, { useState, useEffect, useRef, useCallback } from 'react';
import { TAGS } from './logic/tags';
import { useTimer } from './hooks/useTimer';
import { getLogicalDateStr } from './logic/Timer';
import { getStorageMode, setStorageMode, subscribeStorageMode } from './logic/Storage';
import {
  getLocalStatByDate,
  upsertLocalStat,
  seedFromLegacyTimerState,
  getAllLocalStats,
  exportLocalStatsJson,
  importLocalStatsJson
} from './logic/localStatsDb';
import { upsertCloudStatsCache } from './logic/cloudStatsCache';
import TodoWidget from './components/TodoWidget';
import NotesWidget from './components/NotesWidget';
import SpotifyWidget from './components/SpotifyWidget';
import StatsWidget from './components/StatsWidget';
import AmbientSoundWidget from './components/AmbientSoundWidget';
import DailyGoalRing from './components/DailyGoalRing';
import StreakBadge from './components/StreakBadge';
import BackgroundLayer from './components/BackgroundLayer';
import VinylRecord from './components/ImmersiveVinylTheme';
import StatsPage from './pages/StatsPage';
import './index.css';

// Auth & Convex
import { useAppUser } from './logic/authContext';
import AuthButton from './components/AuthButton';
import { useConvex, useMutation } from 'convex/react';
import { api } from '../convex/_generated/api';
import { Routes, Route, Navigate, NavLink, useNavigate, useLocation } from 'react-router-dom';

function areStatsEqual(a, b) {
  if (!a || !b) return false;
  if (a.date !== b.date || a.totalMs !== b.totalMs) return false;
  const aLaps = a.laps || [];
  const bLaps = b.laps || [];
  if (aLaps.length !== bLaps.length) return false;
  for (let i = 0; i < aLaps.length; i += 1) {
    if (aLaps[i] !== bLaps[i]) return false;
  }
  const aTags = a.tags || {};
  const bTags = b.tags || {};
  const aKeys = Object.keys(aTags);
  const bKeys = Object.keys(bTags);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bTags, key) || aTags[key] !== bTags[key]) {
      return false;
    }
  }
  return true;
}

function mergeStatPayloads(base, incoming) {
  if (!incoming) return base;
  if (!base) {
    return {
      date: incoming.date,
      totalMs: incoming.totalMs || 0,
      laps: Array.isArray(incoming.laps) ? [...incoming.laps] : [],
      tags: incoming.tags && typeof incoming.tags === 'object' ? { ...incoming.tags } : {}
    };
  }
  const mergedTags = { ...(base.tags || {}) };
  if (incoming.tags && typeof incoming.tags === 'object') {
    for (const [tag, duration] of Object.entries(incoming.tags)) {
      if ((mergedTags[tag] || 0) < duration) {
        mergedTags[tag] = duration;
      }
    }
  }
  const baseLaps = Array.isArray(base.laps) ? base.laps : [];
  const incomingLaps = Array.isArray(incoming.laps) ? incoming.laps : [];
  const mergedLaps = incomingLaps.length > baseLaps.length ? [...incomingLaps] : [...baseLaps];
  return {
    date: base.date || incoming.date,
    totalMs: Math.max(base.totalMs || 0, incoming.totalMs || 0),
    laps: mergedLaps,
    tags: mergedTags
  };
}

const CLOUD_QUERY_TIMEOUT_MS = 5000;
const CLOUD_MUTATION_TIMEOUT_MS = 8000;

function withTimeout(promise, timeoutMs, label) {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  });
}

function queryConvexOnceWithTimeout(
  convexClient,
  queryRef,
  args,
  { timeoutMs = CLOUD_QUERY_TIMEOUT_MS, signal } = {}
) {
  const watch = convexClient.watchQuery(queryRef, args);
  try {
    const existingResult = watch.localQueryResult();
    if (existingResult !== undefined) {
      return Promise.resolve(existingResult);
    }
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = null;
    let timerId = null;
    let abortHandler = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
        abortHandler = null;
      }
      if (typeof unsubscribe === 'function') {
        const unsub = unsubscribe;
        unsubscribe = null;
        try {
          unsub();
        } catch {
          // Ignore unsubscribe errors if client already closed
        }
      }
    };

    const settle = (fn) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    abortHandler = () => {
      settle(() => reject(new DOMException('Aborted', 'AbortError')));
    };

    if (signal?.aborted) {
      abortHandler();
      return;
    }
    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    timerId = setTimeout(() => {
      settle(() => reject(new Error(`Convex query timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    const unsub = watch.onUpdate(() => {
      try {
        const result = watch.localQueryResult();
        if (result !== undefined) {
          settle(() => resolve(result));
        }
      } catch (err) {
        settle(() => reject(err));
      }
    });

    if (settled) {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe errors
      }
    } else {
      unsubscribe = unsub;
    }
  });
}

function App() {
  const { mode, isRunning, timeRemaining, timeElapsed, dailyTotal, laps, tags, currentTag, currentDate, start, pause, reset, lap, setMode, setTag, setDuration, formatTime, syncFromDb, showShortcuts, setShowShortcuts, autoChain, setAutoChain, focusMode, setFocusMode, sleepNotice, dismissSleepNotice } = useTimer();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date());

  const [showCustomInput, setShowCustomInput] = useState(false);
  const [customMinutes, setCustomMinutes] = useState("");
  
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  
  const [activeWidget, setActiveWidget] = useState(null); // 'tasks' | 'music' | 'notes' | 'ambient' | null
  const [showStats, setShowStats] = useState(false);

  const [theme, setTheme] = useState(() => localStorage.getItem('flocus-theme') || 'default');
  const [customColor, setCustomColor] = useState(() => localStorage.getItem('flocus-custom-color') || '#FFEE00');
  const [backgroundType, setBackgroundType] = useState(() => localStorage.getItem('flocus-background') || 'breathe');
  const [vinylTheme, setVinylTheme] = useState(() => localStorage.getItem('flocus-vinyl-theme') === 'true');
  const [spotifyPlayback, setSpotifyPlayback] = useState({ track: null, isPlaying: false, progress: 0, duration: 0 });
  const spotifyRef = useRef(null);
  const [deferredPrompt, setDeferredPrompt] = useState(null);

  const location = useLocation();
  const navigate = useNavigate();
  const modeRef = useRef(mode);
  const pathRef = useRef(null);
  const isStatsPage = location.pathname.startsWith('/stats');

  // Sync Mode to URL (When timer auto-chains or mode changes internally)
  useEffect(() => {
    if (mode !== modeRef.current) {
      modeRef.current = mode;
      if (mode === 'home' && location.pathname !== '/') navigate('/');
      if (mode === 'stopwatch' && location.pathname !== '/stopwatch') navigate('/stopwatch');
      if (mode === 'pomodoro' && location.pathname !== '/timer') navigate('/timer');
      if ((mode === 'break' || mode === 'shortBreak' || mode === 'longBreak') && location.pathname !== '/break') navigate('/break');
    }
  }, [mode, navigate, location.pathname]);

  // Sync URL to Mode (When user navigates via browser or links)
  useEffect(() => {
    if (location.pathname !== pathRef.current) {
      pathRef.current = location.pathname;
      if (location.pathname === '/' && mode !== 'home') setMode('home');
      if (location.pathname === '/stopwatch' && mode !== 'stopwatch') setMode('stopwatch');
      if (location.pathname === '/timer' && mode !== 'pomodoro') setMode('pomodoro');
      if (location.pathname === '/break' && mode !== 'break' && mode !== 'shortBreak' && mode !== 'longBreak') setMode('shortBreak');
    }
  }, [location.pathname, mode, setMode]);

  useEffect(() => {
    const handleBeforeInstallPrompt = (e) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.remove('theme-ocean', 'theme-ember');
    document.documentElement.style.removeProperty('--color-primary');

    if (theme === 'ocean') document.documentElement.classList.add('theme-ocean');
    else if (theme === 'ember') document.documentElement.classList.add('theme-ember');
    else if (theme === 'custom') {
      const hex = customColor.replace('#', '');
      const r = parseInt(hex.substring(0, 2), 16);
      const g = parseInt(hex.substring(2, 4), 16);
      const b = parseInt(hex.substring(4, 6), 16);
      document.documentElement.style.setProperty('--color-primary', `${r}, ${g}, ${b}`);
    }

    localStorage.setItem('flocus-theme', theme);
    localStorage.setItem('flocus-custom-color', customColor);
  }, [theme, customColor]);

  useEffect(() => {
    localStorage.setItem('flocus-background', backgroundType);
  }, [backgroundType]);

  useEffect(() => {
    localStorage.setItem('flocus-vinyl-theme', vinylTheme ? 'true' : 'false');
  }, [vinylTheme]);

  // Quotes system
  const QUOTES = [
    "The secret of getting ahead is getting started.",
    "Focus on being productive instead of busy.",
    "Do what you can, with what you have, where you are.",
    "It's not about having time, it's about making time.",
    "Small daily improvements lead to stunning results.",
    "Your focus determines your reality.",
    "Deep work is the superpower of the 21st century.",
    "The only way to do great work is to love what you do.",
    "Discipline is choosing between what you want now and what you want most.",
    "Don't count the days, make the days count.",
    "Success is the sum of small efforts repeated day in and day out.",
    "You don't have to be great to start, but you have to start to be great.",
    "The mind is everything. What you think, you become.",
    "Action is the foundational key to all success.",
    "Starve your distractions, feed your focus.",
    "Be so good they can't ignore you.",
    "Progress, not perfection.",
    "One hour of focused work beats three hours of distracted effort.",
    "The best time to plant a tree was 20 years ago. The second best time is now.",
    "You are what you repeatedly do. Excellence is not an act, but a habit."
  ];
  const [currentQuote, setCurrentQuote] = useState(() => QUOTES[Math.floor(Math.random() * QUOTES.length)]);
  const [quoteVisible, setQuoteVisible] = useState(true);

  useEffect(() => {
    if (mode !== 'home') return;
    const interval = setInterval(() => {
      setQuoteVisible(false);
      setTimeout(() => {
        setCurrentQuote(QUOTES[Math.floor(Math.random() * QUOTES.length)]);
        setQuoteVisible(true);
      }, 700);
    }, 30000);
    return () => clearInterval(interval);
  }, [mode]);

  const getGreeting = () => {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 12) return 'Good morning';
    if (hour >= 12 && hour < 17) return 'Good afternoon';
    if (hour >= 17 && hour < 21) return 'Good evening';
    return 'Good night';
  };

  // Auth & Storage State
  const { user } = useAppUser();
  const userId = user?.id || null;
  const convex = useConvex();
  const syncStats = useMutation(api.stats.syncDailyTotal);

  const [storageMode, setStorageModeState] = useState(() => getStorageMode());
  const [logicalDate, setLogicalDate] = useState(() => getLogicalDateStr());
  const [backupNotice, setBackupNotice] = useState(null);
  const importFileInputRef = useRef(null);

  useEffect(() => {
    const unsubscribe = subscribeStorageMode((nextMode) => {
      setStorageModeState(nextMode);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!backupNotice) return;
    const timeoutId = setTimeout(() => {
      setBackupNotice(null);
    }, 5000);
    return () => clearTimeout(timeoutId);
  }, [backupNotice]);

  // Keep latest timer stats & syncFromDb callback in refs so intervals/listeners stay lightweight
  const latestStats = useRef({ currentDate, dailyTotal, laps, tags });
  useEffect(() => {
    latestStats.current = { currentDate, dailyTotal, laps, tags };
  }, [currentDate, dailyTotal, laps, tags]);

  const syncFromDbRef = useRef(syncFromDb);
  useEffect(() => {
    syncFromDbRef.current = syncFromDb;
  }, [syncFromDb]);

  const lastSyncedCloudRef = useRef(null);
  const inFlightCloudPayloadRef = useRef(null);
  const cloudHydratedKeyRef = useRef(null);
  const activeCloudKeyRef = useRef(null);

  const getCurrentTodayPayload = useCallback(() => {
    const {
      currentDate: timerDate,
      dailyTotal: currentTotal,
      laps: currentLaps,
      tags: currentTags
    } = latestStats.current;
    if (timerDate && timerDate !== logicalDate) {
      return null;
    }
    return {
      date: logicalDate,
      totalMs: currentTotal || 0,
      laps: Array.isArray(currentLaps) ? [...currentLaps] : [],
      tags: currentTags && typeof currentTags === 'object' ? { ...currentTags } : {}
    };
  }, [logicalDate]);

  const flushLocalNow = useCallback(() => {
    const payload = getCurrentTodayPayload();
    if (!payload || !(payload.totalMs > 0 || payload.laps.length > 0)) {
      return Promise.resolve(null);
    }
    return upsertLocalStat(payload).catch((err) => {
      console.warn('[App] Local stat save failed:', err);
      return null;
    });
  }, [getCurrentTodayPayload]);

  const flushCloudIfNeeded = useCallback(async () => {
    if (storageMode !== 'cloud' || !userId) return;
    const payload = getCurrentTodayPayload();
    if (!payload || !(payload.totalMs > 0 || payload.laps.length > 0)) return;

    const hydrationKey = `${userId}:${payload.date}`;
    if (cloudHydratedKeyRef.current !== hydrationKey) return;
    if (areStatsEqual(lastSyncedCloudRef.current, payload)) return;
    if (areStatsEqual(inFlightCloudPayloadRef.current, payload)) return;

    inFlightCloudPayloadRef.current = payload;
    try {
      await withTimeout(
        syncStats({
          date: payload.date,
          totalMs: payload.totalMs,
          laps: payload.laps,
          tags: payload.tags
        }),
        CLOUD_MUTATION_TIMEOUT_MS,
        'syncDailyTotal'
      );
      if (activeCloudKeyRef.current === hydrationKey) {
        lastSyncedCloudRef.current = {
          date: payload.date,
          totalMs: payload.totalMs,
          laps: [...payload.laps],
          tags: { ...payload.tags }
        };
        upsertCloudStatsCache(userId, payload, { overwriteExisting: true });
      }
    } catch (err) {
      console.error('Failed to sync stats to Convex:', err);
    } finally {
      if (inFlightCloudPayloadRef.current === payload) {
        inFlightCloudPayloadRef.current = null;
      }
    }
  }, [storageMode, userId, getCurrentTodayPayload, syncStats]);

  // Hydrate today's stats on mount, login, storage mode switch, or 4 AM IST rollover
  useEffect(() => {
    let cancelled = false;
    const today = logicalDate;

    if (storageMode === 'local') {
      activeCloudKeyRef.current = null;
      cloudHydratedKeyRef.current = null;
      lastSyncedCloudRef.current = null;
      inFlightCloudPayloadRef.current = null;

      seedFromLegacyTimerState()
        .then(() => getLocalStatByDate(today))
        .then((localStat) => {
          if (cancelled || !localStat || localStat.date !== today) return;
          syncFromDbRef.current(
            localStat.totalMs || 0,
            localStat.laps || [],
            localStat.tags || {}
          );
        })
        .catch((err) => {
          console.warn('[App] Failed to hydrate local stats:', err);
        });

      return () => {
        cancelled = true;
      };
    }

    if (!userId) {
      activeCloudKeyRef.current = null;
      cloudHydratedKeyRef.current = null;
      lastSyncedCloudRef.current = null;
      inFlightCloudPayloadRef.current = null;
      return () => {
        cancelled = true;
      };
    }

    const controller = new AbortController();
    const hydrationKey = `${userId}:${today}`;
    activeCloudKeyRef.current = hydrationKey;
    cloudHydratedKeyRef.current = null;
    lastSyncedCloudRef.current = null;
    inFlightCloudPayloadRef.current = null;

    (async () => {
      // 1. Hydrate local stats immediately before/independently of Convex query
      let localStat = null;
      try {
        await seedFromLegacyTimerState();
        localStat = await getLocalStatByDate(today);
        if (cancelled) return;
        if (localStat && localStat.date === today) {
          syncFromDbRef.current(
            localStat.totalMs || 0,
            localStat.laps || [],
            localStat.tags || {}
          );
        }
      } catch (localErr) {
        console.warn('[App] Failed to hydrate local stats before cloud sync:', localErr);
      }

      if (cancelled) return;

      // 2. Fetch today's cloud stat via cancellable watchQuery with bounded timeout
      try {
        const todayStat = await queryConvexOnceWithTimeout(
          convex,
          api.stats.getTodayStat,
          { date: today },
          { timeoutMs: CLOUD_QUERY_TIMEOUT_MS, signal: controller.signal }
        );
        if (cancelled) return;

        const cloudRecord = todayStat
          ? {
              date: today,
              totalMs: todayStat.totalMs || 0,
              laps: Array.isArray(todayStat.laps) ? [...todayStat.laps] : [],
              tags: todayStat.tags && typeof todayStat.tags === 'object' ? { ...todayStat.tags } : {}
            }
          : null;

        lastSyncedCloudRef.current = cloudRecord;

        if (cloudRecord) {
          syncFromDbRef.current(
            cloudRecord.totalMs,
            cloudRecord.laps,
            cloudRecord.tags
          );
        }

        const current = getCurrentTodayPayload() || {
          date: today,
          totalMs: 0,
          laps: [],
          tags: {}
        };
        const merged = mergeStatPayloads(
          mergeStatPayloads(current, localStat && localStat.date === today ? localStat : null),
          cloudRecord
        );

        if (merged.totalMs > 0 || merged.laps.length > 0) {
          upsertLocalStat(merged).catch((err) => {
            console.warn('[App] Failed to mirror today stat locally:', err);
          });
        }

        cloudHydratedKeyRef.current = hydrationKey;

        if (
          (merged.totalMs > 0 || merged.laps.length > 0) &&
          (!cloudRecord || !areStatsEqual(merged, cloudRecord))
        ) {
          inFlightCloudPayloadRef.current = merged;
          try {
            await withTimeout(
              syncStats({
                date: merged.date,
                totalMs: merged.totalMs,
                laps: merged.laps,
                tags: merged.tags
              }),
              CLOUD_MUTATION_TIMEOUT_MS,
              'syncDailyTotal'
            );
            if (!cancelled && activeCloudKeyRef.current === hydrationKey) {
              lastSyncedCloudRef.current = {
                date: merged.date,
                totalMs: merged.totalMs,
                laps: [...merged.laps],
                tags: { ...merged.tags }
              };
              upsertCloudStatsCache(userId, merged, { overwriteExisting: true });
            }
          } catch (syncErr) {
            console.error('Failed to sync initial stats to Convex:', syncErr);
          } finally {
            if (inFlightCloudPayloadRef.current === merged) {
              inFlightCloudPayloadRef.current = null;
            }
          }
        }
      } catch (err) {
        if (cancelled || err?.name === 'AbortError') return;
        console.warn('[App] One-shot Convex today query failed; keeping local fallback:', err);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [storageMode, userId, logicalDate, convex, getCurrentTodayPayload, syncStats]);

  // Periodic local IndexedDB/localStorage save every 5 seconds while running (zero network cost)
  useEffect(() => {
    if (!isRunning) return;
    const intervalId = setInterval(() => {
      flushLocalNow();
    }, 5000);
    return () => clearInterval(intervalId);
  }, [isRunning, flushLocalNow]);

  // Periodic cloud sync every 5 minutes while running in cloud mode (local DB still saves every 5s)
  useEffect(() => {
    if (storageMode !== 'cloud' || !userId || !isRunning) return;
    const intervalId = setInterval(() => {
      flushCloudIfNeeded();
    }, 300000);
    return () => clearInterval(intervalId);
  }, [storageMode, userId, isRunning, flushCloudIfNeeded]);

  // Save immediately when timer pauses/stops
  const lapCount = laps ? laps.length : 0;
  useEffect(() => {
    if (!isRunning && (dailyTotal > 0 || lapCount > 0)) {
      flushLocalNow();
      flushCloudIfNeeded();
    }
  }, [isRunning, dailyTotal, lapCount, flushLocalNow, flushCloudIfNeeded]);

  // Save immediately when lap count changes
  const prevLapCountRef = useRef(lapCount);
  useEffect(() => {
    if (lapCount === prevLapCountRef.current) return;
    const increased = lapCount > prevLapCountRef.current;
    prevLapCountRef.current = lapCount;
    if (increased || lapCount > 0) {
      flushLocalNow();
      flushCloudIfNeeded();
    }
  }, [lapCount, flushLocalNow, flushCloudIfNeeded]);

  // Flush on tab hide or page unload
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushLocalNow();
        flushCloudIfNeeded();
      }
    };
    const handlePageHide = () => {
      flushLocalNow();
      flushCloudIfNeeded();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [flushLocalNow, flushCloudIfNeeded]);

  const handleExportJson = async () => {
    try {
      const today = getLogicalDateStr();
      await flushLocalNow();
      const allStats = await getAllLocalStats();
      const json = exportLocalStatsJson(allStats);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `focus10010-backup-${today}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setBackupNotice({
        type: 'success',
        text: `Exported ${allStats.length} day${allStats.length === 1 ? '' : 's'} to JSON backup.`
      });
    } catch (err) {
      console.error('[App] Failed to export JSON backup:', err);
      setBackupNotice({
        type: 'error',
        text: err?.message || 'Failed to export JSON backup.'
      });
    }
  };

  const handleImportJson = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const result = await importLocalStatsJson(text, { mode: 'merge' });
      const today = getLogicalDateStr();
      const todayStat = await getLocalStatByDate(today);
      if (todayStat) {
        syncFromDbRef.current(
          todayStat.totalMs || 0,
          todayStat.laps || [],
          todayStat.tags || {}
        );
      }

      if (storageMode === 'cloud' && userId && result.importedCount > 0) {
        try {
          const allStats = await getAllLocalStats();
          for (let i = 0; i < allStats.length; i += 500) {
            await withTimeout(
              convex.mutation(api.stats.importStatsBatch, {
                entries: allStats.slice(i, i + 500)
              }),
              CLOUD_MUTATION_TIMEOUT_MS,
              'importStatsBatch'
            );
          }
          if (todayStat) {
            lastSyncedCloudRef.current = {
              date: today,
              totalMs: todayStat.totalMs || 0,
              laps: [...(todayStat.laps || [])],
              tags: { ...(todayStat.tags || {}) }
            };
          }
          upsertCloudStatsCache(userId, allStats, { overwriteExisting: true });
          setBackupNotice({
            type: 'success',
            text: `Imported ${result.importedCount} day${result.importedCount === 1 ? '' : 's'} (local + cloud).`
          });
        } catch (cloudErr) {
          console.warn('[App] Cloud import sync failed after local restore:', cloudErr);
          setBackupNotice({
            type: 'success',
            text: `Imported ${result.importedCount} day${result.importedCount === 1 ? '' : 's'} locally (cloud sync failed).`
          });
        }
      } else {
        setBackupNotice({
          type: 'success',
          text: `Imported ${result.importedCount} day${result.importedCount === 1 ? '' : 's'} (${result.totalCount} total).`
        });
      }
    } catch (err) {
      console.error('[App] Failed to import JSON backup:', err);
      setBackupNotice({
        type: 'error',
        text: err?.message || 'Invalid JSON backup file.'
      });
    } finally {
      e.target.value = '';
    }
  };

  useEffect(() => {
    const timerId = setInterval(() => {
      setCurrentTime(new Date());
      const nextDate = getLogicalDateStr();
      setLogicalDate((prev) => (prev === nextDate ? prev : nextDate));
    }, 1000);
    return () => clearInterval(timerId);
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('code') || params.has('error')) {
      setActiveWidget('music');
    }
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.log(`Error attempting to enable full-screen mode: ${err.message}`);
      });
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen();
      }
    }
  };

  const formatClock = (date) => {
    let hours = date.getHours();
    let minutes = date.getMinutes();
    hours = hours < 10 ? '0' + hours : hours;
    minutes = minutes < 10 ? '0' + minutes : minutes;
    return `${hours}:${minutes}`;
  };

  const getDisplayTime = () => {
    if (mode === 'home') return formatClock(currentTime);
    if (mode === 'pomodoro' || mode === 'break') return formatTime(timeRemaining);
    if (mode === 'stopwatch') return formatTime(timeElapsed);
    return '00:00';
  };

  const handlePresetClick = (minutes) => {
    setDuration(minutes * 60);
    setShowCustomInput(false);
  };

  const handleCustomSubmit = (e) => {
    e.preventDefault();
    const mins = parseInt(customMinutes, 10);
    if (!isNaN(mins) && mins > 0) {
      setDuration(mins * 60);
      setShowCustomInput(false);
      setCustomMinutes("");
    }
  };

  const timerWidgetUi = (
    <div className="flex flex-col items-center mt-stack-md glass-panel p-glass-padding rounded-lg">
      
      {(mode === 'pomodoro' || mode === 'break') && (
        <div className="flex gap-2 mb-6 flex-wrap justify-center">
          {mode === 'pomodoro' && (
            <>
              <button onClick={() => handlePresetClick(25)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">25m</button>
              <button onClick={() => handlePresetClick(60)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">1h</button>
              <button onClick={() => handlePresetClick(180)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">3h</button>
            </>
          )}
          {mode === 'break' && (
            <>
              <button onClick={() => handlePresetClick(10)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">10m</button>
              <button onClick={() => handlePresetClick(15)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">15m</button>
              <button onClick={() => handlePresetClick(30)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">30m</button>
            </>
          )}
          <button onClick={() => setShowCustomInput(!showCustomInput)} className="px-4 py-1 rounded-full border border-white/20 text-primary text-sm hover:bg-white/10">Custom</button>
        </div>
      )}

      {showCustomInput && (mode === 'pomodoro' || mode === 'break') && (
        <form onSubmit={handleCustomSubmit} className="flex gap-2 mb-6">
          <input 
            type="number" 
            min="1"
            value={customMinutes}
            onChange={(e) => setCustomMinutes(e.target.value)}
            placeholder="Minutes" 
            className="bg-black/30 border border-white/20 rounded-md px-3 py-1 text-primary w-24 text-center focus:outline-none"
          />
          <button type="submit" className="px-3 py-1 bg-white/20 text-primary rounded-md hover:bg-white/30">Set</button>
        </form>
      )}

      <div className="flex items-center gap-stack-md">
        <button onClick={isRunning ? pause : start} className="p-3 rounded-full bg-white/10 hover:bg-white/20 transition-colors w-12 h-12 flex items-center justify-center">
          <span className="material-symbols-outlined text-primary">{isRunning ? 'pause' : 'play_arrow'}</span>
        </button>
        {mode === 'stopwatch' && (
          <button onClick={lap} className="px-6 py-2 rounded-full border border-white/30 text-primary hover:bg-white/10 transition-colors">Lap</button>
        )}
        {(mode === 'pomodoro' || mode === 'break') && (
          <button onClick={reset} className="px-6 py-2 rounded-full border border-white/30 text-primary hover:bg-white/10 transition-colors">Reset</button>
        )}
      </div>
      
      <p className="mt-stack-sm font-label-caps text-label-caps text-primary/60">
        Total Daily Focus Time: {formatTime(dailyTotal)}
      </p>
    </div>
  );

  const isTimerRoute = mode === 'stopwatch' || mode === 'pomodoro' || mode === 'break';
  const showVinyl = vinylTheme && isTimerRoute && spotifyPlayback.track;

  return (
    <>
      <SpotifyWidget ref={spotifyRef} isOpen={activeWidget === 'music'} onClose={() => setActiveWidget(null)} onPlaybackChange={setSpotifyPlayback} />
      <BackgroundLayer backgroundType={backgroundType} />

      {/* Device Sleep Recovery Notice */}
      {sleepNotice && (
        <div className="fixed top-6 left-1/2 -translate-x-1/2 z-[80] pointer-events-auto flex items-center gap-3 px-5 py-2.5 rounded-full bg-[#18181b]/95 border border-white/20 text-white backdrop-blur-2xl shadow-[0_10px_30px_rgba(0,0,0,0.8)] animate-fade-in text-xs md:text-sm">
          <span className="material-symbols-outlined text-amber-400 text-lg">bedtime</span>
          <span>Timer paused while your device was asleep {sleepNotice.durationText ? `(${sleepNotice.durationText})` : ''}</span>
          <button 
            onClick={dismissSleepNotice} 
            className="ml-1 text-white/50 hover:text-white transition-colors flex items-center"
            title="Dismiss"
          >
            <span className="material-symbols-outlined text-sm">close</span>
          </button>
        </div>
      )}

      {/* Focus Mode Dimmer */}
      <div 
        className={`fixed inset-0 pointer-events-none transition-all duration-1000 z-0 ${focusMode && isRunning ? 'opacity-100 bg-black/60' : 'opacity-0 bg-transparent'}`} 
        style={{ boxShadow: focusMode && isRunning ? 'inset 0 0 200px rgba(0,0,0,0.8)' : 'none' }}
      />

      {/* Top Left - Lap Report */}
      {!isFullscreen && !isStatsPage && (
        <div className={`absolute top-4 left-4 md:top-6 md:left-6 z-50 flex flex-col gap-2 max-w-[80vw] md:max-w-none transition-opacity duration-1000 ${focusMode && isRunning ? 'opacity-0 pointer-events-none [&>*]:pointer-events-none' : 'pointer-events-none [&>*]:pointer-events-auto'}`}>
          {mode === 'stopwatch' && !showVinyl && (
            <div className="glass-panel p-3 md:p-4 rounded-xl min-w-[150px] md:min-w-[200px] max-h-[250px] overflow-y-auto no-scrollbar border border-white/10 shadow-lg animate-fade-in">
              <h3 className="text-primary font-label-caps text-label-caps mb-2 opacity-80">Lap Report</h3>
              {!laps || laps.length === 0 ? (
                <p className="text-on-surface-variant text-sm italic">No laps yet.</p>
              ) : (
                <ul className="space-y-2">
                  {laps.map((lapTime, index) => (
                    <li key={index} className="flex justify-between text-sm text-primary gap-4">
                      <span className="opacity-80">Lap {index + 1}</span>
                      <span className="tabular-nums font-mono opacity-90">{formatTime(lapTime)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* Top Right - Daily Goal + Streak OR Compact Timer (when vinyl is active) */}
      {!isFullscreen && !isStatsPage && (
        <div className={`absolute top-4 right-4 md:top-6 md:right-6 z-50 flex flex-col items-end gap-3 transition-opacity duration-1000 ${focusMode && isRunning ? 'opacity-0 pointer-events-none [&>*]:pointer-events-none' : 'pointer-events-none [&>*]:pointer-events-auto'}`}>
          {showVinyl ? (
            <>
              {/* Compact glassmorphic timer panel */}
              <div className="pointer-events-auto flex items-center gap-4 px-5 py-2.5 rounded-2xl bg-white/[0.06] backdrop-blur-2xl border border-white/[0.12] shadow-2xl animate-fade-in">
                <div className="flex flex-col items-start">
                  <div className="flex items-center gap-1.5 text-[10px] tracking-wider uppercase font-semibold text-white/40">
                    <span className="material-symbols-outlined text-xs">{mode === 'stopwatch' ? 'timer' : 'hourglass_empty'}</span>
                    <span>{mode === 'stopwatch' ? 'Stopwatch' : mode === 'break' ? 'Break' : 'Focus'}</span>
                  </div>
                  <span className="font-mono text-2xl md:text-3xl font-bold tracking-tight text-primary tabular-nums">
                    {mode === 'stopwatch' ? formatTime(timeElapsed) : formatTime(timeRemaining)}
                  </span>
                </div>
                <div className="h-8 w-px bg-white/10" />
                <div className="flex items-center gap-1.5">
                  <button onClick={isRunning ? pause : start} className="w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 text-primary flex items-center justify-center transition-all active:scale-95">
                    <span className="material-symbols-outlined text-lg">{isRunning ? 'pause' : 'play_arrow'}</span>
                  </button>
                  {mode === 'stopwatch' && (
                    <button onClick={lap} className="w-8 h-8 rounded-full bg-transparent hover:bg-white/10 text-white/50 hover:text-white flex items-center justify-center transition-colors">
                      <span className="material-symbols-outlined text-sm">flag</span>
                    </button>
                  )}
                </div>
              </div>
              {/* Laps list below timer when in stopwatch mode */}
              {mode === 'stopwatch' && laps && laps.length > 0 && (
                <div className="pointer-events-auto w-full bg-white/[0.04] backdrop-blur-xl border border-white/10 rounded-2xl p-3 max-h-40 overflow-y-auto no-scrollbar shadow-xl animate-fade-in">
                  <ul className="space-y-1">
                    {laps.map((lapTime, i) => (
                      <li key={i} className="flex justify-between text-xs text-white/80">
                        <span className="text-white/40">Lap {i + 1}</span>
                        <span className="font-mono">{formatTime(lapTime)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : (
            <>
              <DailyGoalRing dailyTotal={dailyTotal} formatTime={formatTime} />
              <StreakBadge user={user} dailyTotal={dailyTotal} storageMode={storageMode} />
            </>
          )}
        </div>
      )}

      <main className="flex-grow flex flex-col items-center justify-center z-10 text-center relative w-full h-full transition-opacity duration-300 px-4">
        {showVinyl ? (
          /* Vinyl Record replaces the clock */
          <VinylRecord
            track={spotifyPlayback.track}
            isPlaying={spotifyPlayback.isPlaying}
            onTogglePlay={() => spotifyRef.current?.togglePlay()}
            spotifyControls={spotifyRef.current}
          />
        ) : (
          <>
            <h1 className="font-display-clock text-display-clock-mobile md:text-display-clock drop-shadow-2xl text-primary font-bold tracking-tighter tabular-nums" id="main-clock">
              {getDisplayTime()}
            </h1>
        
            <Routes>
              <Route path="/" element={
                <div className="mt-stack-md flex flex-col items-center gap-3 animate-fade-in">
                  <p className="font-h2 text-h2 text-primary font-medium tracking-wide">
                    {getGreeting()}{user?.firstName ? `, ${user.firstName}` : ''}
                  </p>
                  <p className="font-body-lg text-body-lg text-primary/60 font-light tracking-wide italic max-w-md transition-opacity duration-700" style={{opacity: quoteVisible ? 1 : 0}}>
                    "{currentQuote}"
                  </p>
                </div>
              } />
              <Route path="/stopwatch" element={timerWidgetUi} />
              <Route path="/timer" element={timerWidgetUi} />
              <Route path="/break" element={timerWidgetUi} />
              <Route path="/stats" element={<StatsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </>
        )}
      </main>

      {/* Left panel widgets */}
      {!isStatsPage && (
        <div className={`absolute bottom-4 left-4 md:bottom-6 md:left-6 z-50 flex flex-col gap-4 transition-opacity duration-1000 ${focusMode && isRunning ? 'opacity-0 pointer-events-none [&>*]:pointer-events-none' : 'pointer-events-none [&>*]:pointer-events-auto'}`}>
          
          {/* Active Widget Render */}
          <div className="relative">
            {activeWidget === 'tasks' && <TodoWidget onClose={() => setActiveWidget(null)} />}
            {activeWidget === 'notes' && <NotesWidget onClose={() => setActiveWidget(null)} />}
            
            <AmbientSoundWidget isOpen={activeWidget === 'ambient'} onClose={() => setActiveWidget(null)} />
          </div>

          <div className="group flex items-center">
            <div className="glass-panel rounded-full flex shadow-2xl border border-white/20 overflow-hidden transition-all duration-500 max-w-[50px] group-hover:max-w-[500px] h-[50px]">
              {/* Collapsed Icon */}
              <div className="flex items-center justify-center w-[50px] h-[50px] shrink-0 text-on-surface-variant group-hover:text-primary transition-colors cursor-default">
                 <span className="material-symbols-outlined text-[24px]">widgets</span>
              </div>
              
              {/* Expanded Content */}
              <div className="flex gap-1 md:gap-2 pr-3 md:pr-4 py-1 items-center opacity-0 group-hover:opacity-100 transition-opacity duration-500 min-w-max">
                <button onClick={() => setActiveWidget(activeWidget === 'tasks' ? null : 'tasks')} className={`text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex flex-col items-center group/btn ${activeWidget === 'tasks' ? 'bg-white/20 text-primary' : ''}`}>
                  <span className="material-symbols-outlined group-hover/btn:text-primary transition-colors text-[20px]">check_circle</span>
                </button>
                <button onClick={() => setActiveWidget(activeWidget === 'music' ? null : 'music')} className={`text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex flex-col items-center group/btn ${activeWidget === 'music' ? 'bg-white/20 text-primary' : ''}`}>
                  <span className="material-symbols-outlined group-hover/btn:text-primary transition-colors text-[20px]">music_note</span>
                </button>
                <button onClick={() => setActiveWidget(activeWidget === 'notes' ? null : 'notes')} className={`text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex flex-col items-center group/btn ${activeWidget === 'notes' ? 'bg-white/20 text-primary' : ''}`}>
                  <span className="material-symbols-outlined group-hover/btn:text-primary transition-colors text-[20px]">edit_note</span>
                </button>
                <button onClick={() => setActiveWidget(activeWidget === 'ambient' ? null : 'ambient')} className={`text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex flex-col items-center group/btn ${activeWidget === 'ambient' ? 'bg-white/20 text-primary' : ''}`}>
                  <span className="material-symbols-outlined group-hover/btn:text-primary transition-colors text-[20px]">spa</span>
                </button>
                
                <div className="w-[1px] h-6 bg-white/20 mx-1"></div>
                
                <div className="relative group/tag flex items-center">
                  <select 
                    value={currentTag} 
                    onChange={(e) => setTag(e.target.value)} 
                    className="appearance-none bg-transparent hover:bg-white/10 transition-all py-2 pl-8 pr-3 rounded-full text-on-surface-variant group-hover/tag:text-primary focus:outline-none cursor-pointer text-sm font-medium h-[36px] leading-tight"
                  >
                    {TAGS.map(tag => (
                      <option key={tag} className="bg-surface text-primary" value={tag}>{tag}</option>
                    ))}
                  </select>
                  <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-2 text-on-surface-variant group-hover/tag:text-primary transition-colors">
                    <span className="material-symbols-outlined text-[18px]">sell</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Right panel options */}
      <div className={`absolute bottom-4 right-4 md:bottom-6 md:right-6 z-50 flex flex-col items-end gap-2 transition-opacity duration-1000 ${focusMode && isRunning ? 'opacity-0 pointer-events-none [&>*]:pointer-events-none' : 'pointer-events-none [&>*]:pointer-events-auto'}`}>
        
        <div className="relative w-full">
          {showStats && <StatsWidget user={user} storageMode={storageMode} dailyTotal={dailyTotal} laps={laps} tags={tags} onClose={() => setShowStats(false)} />}
        </div>

        {rightPanelOpen && (
          <div className="glass-panel rounded-[2rem] p-3 flex flex-col gap-3 shadow-2xl border border-white/20 animate-fade-in origin-bottom-right">
            
            <AuthButton />

            <NavLink to="/" className={({isActive}) => `${isActive ? 'bg-white/20 text-primary' : 'text-on-surface-variant hover:bg-white/10'} transition-all p-2 rounded-full flex items-center justify-center`} title="Home">
              <span className="material-symbols-outlined text-[20px]" style={{fontVariationSettings: mode === 'home' ? "'FILL' 1" : "'FILL' 0"}}>home</span>
            </NavLink>
            
            <NavLink to="/stopwatch" className={({isActive}) => `${isActive ? 'bg-white/20 text-primary' : 'text-on-surface-variant hover:bg-white/10'} transition-all p-2 rounded-full flex items-center justify-center`} title="Stopwatch">
              <span className="material-symbols-outlined text-[20px]" style={{fontVariationSettings: mode === 'stopwatch' ? "'FILL' 1" : "'FILL' 0"}}>timer</span>
            </NavLink>

            <NavLink to="/timer" className={({isActive}) => `${isActive ? 'bg-white/20 text-primary' : 'text-on-surface-variant hover:bg-white/10'} transition-all p-2 rounded-full flex items-center justify-center`} title="Timer">
              <span className="material-symbols-outlined text-[20px]" style={{fontVariationSettings: mode === 'pomodoro' ? "'FILL' 1" : "'FILL' 0"}}>hourglass_empty</span>
            </NavLink>

            <NavLink to="/break" className={({isActive}) => `${isActive ? 'bg-white/20 text-primary' : 'text-on-surface-variant hover:bg-white/10'} transition-all p-2 rounded-full flex items-center justify-center`} title="Break">
              <span className="material-symbols-outlined text-[20px]" style={{fontVariationSettings: mode === 'break' ? "'FILL' 1" : "'FILL' 0"}}>coffee</span>
            </NavLink>

            <button onClick={() => { navigate('/stats'); setRightPanelOpen(false); }} className={`text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex items-center justify-center`} title="Stats">
              <span className="material-symbols-outlined text-[20px]">leaderboard</span>
            </button>

            <button onClick={() => { setSidebarOpen(true); setRightPanelOpen(false); }} className="text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex items-center justify-center" title="Settings">
              <span className="material-symbols-outlined text-[20px]">settings</span>
            </button>

            <button onClick={toggleFullscreen} className="text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex items-center justify-center" title="Fullscreen">
              <span className="material-symbols-outlined text-[20px]">{isFullscreen ? 'fullscreen_exit' : 'fullscreen'}</span>
            </button>
          </div>
        )}

        <button onClick={() => setRightPanelOpen(!rightPanelOpen)} className="glass-panel rounded-full p-4 hover:bg-white/10 transition-all border border-white/20 shadow-2xl bg-surface/50 text-primary">
          <span className="material-symbols-outlined">{rightPanelOpen ? 'close' : 'menu'}</span>
        </button>
      </div>

      {sidebarOpen && (
        <div className="absolute inset-0 bg-black/50 z-[55] backdrop-blur-[2px]" onClick={() => setSidebarOpen(false)}></div>
      )}

      <aside className={`fixed left-0 top-0 h-full w-full max-w-[400px] bg-surface/90 md:bg-surface/80 backdrop-blur-[40px] border-r border-white/10 shadow-[40px_0_80px_rgba(0,0,0,0.3)] z-[60] py-container-padding flex flex-col transition-transform duration-300 ease-in-out ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="px-6 flex justify-between items-center mb-8">
          <div>
            <h1 className="font-h1 text-h1 font-bold text-primary">Focus10010</h1>
            <p className="font-body-md text-body-md text-on-surface-variant">Stay in flow</p>
          </div>
          <button className="text-primary p-2 hover:bg-white/10 rounded-full transition-colors border border-white/5" onClick={() => setSidebarOpen(false)}>
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        
        <div className="px-6 space-y-8 flex-grow overflow-y-auto">
            <section>
              <label className="block font-label-caps text-label-caps text-on-surface-variant mb-stack-sm ml-1">Timer Mode</label>
              <div className="relative">
                <select 
                  value={mode === 'home' ? 'pomodoro' : mode} 
                  onChange={(e) => setMode(e.target.value)} 
                  className="w-full appearance-none bg-surface-container-high/50 border border-white/10 rounded-xl py-4 px-5 font-body-lg text-body-lg text-primary focus:outline-none focus:border-white/30 focus:ring-1 focus:ring-white/30 backdrop-blur-md cursor-pointer transition-colors"
                >
                  <option className="bg-surface-container-highest text-primary" value="pomodoro">Pomodoro (Focus)</option>
                  <option className="bg-surface-container-highest text-primary" value="break">Break</option>
                  <option className="bg-surface-container-highest text-primary" value="stopwatch">Stopwatch</option>
                </select>
                <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-5 text-on-surface-variant">
                  <span className="material-symbols-outlined">expand_more</span>
                </div>
              </div>
            </section>

            <section>
              <label className="block font-label-caps text-label-caps text-on-surface-variant mb-stack-sm ml-1">Preferences</label>
              <div className="bg-surface-container-high/30 rounded-2xl p-glass-padding border border-white/5 flex flex-col gap-6">
                <div className="flex items-center justify-between group cursor-pointer">
                  <div className="flex items-center gap-4">
                    <span className="material-symbols-outlined text-on-surface-variant group-hover:text-primary transition-colors">linear_scale</span>
                    <span className="font-body-lg text-body-lg text-primary">Show timer progress bar</span>
                  </div>
                  <button aria-checked="true" className="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none bg-secondary" role="switch" type="button">
                    <span aria-hidden="true" className="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-on-secondary shadow ring-0 transition duration-200 ease-in-out translate-x-5"></span>
                  </button>
                </div>
                
                <div className="flex items-center justify-between group cursor-pointer" onClick={() => setAutoChain(!autoChain)}>
                  <div className="flex items-center gap-4">
                    <span className="material-symbols-outlined text-on-surface-variant group-hover:text-primary transition-colors">autorenew</span>
                    <span className="font-body-lg text-body-lg text-primary">Auto-chain timers</span>
                  </div>
                  <button aria-checked={autoChain} className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${autoChain ? 'bg-secondary' : 'bg-surface-container-highest'}`} role="switch" type="button">
                    <span aria-hidden="true" className={`pointer-events-none inline-block h-5 w-5 transform rounded-full shadow ring-0 transition duration-200 ease-in-out ${autoChain ? 'translate-x-5 bg-on-secondary' : 'translate-x-0 bg-on-surface-variant'}`}></span>
                  </button>
                </div>

                <div className="flex items-center justify-between group cursor-pointer" onClick={() => setFocusMode(!focusMode)}>
                  <div className="flex items-center gap-4">
                    <span className="material-symbols-outlined text-on-surface-variant group-hover:text-primary transition-colors">visibility_off</span>
                    <span className="font-body-lg text-body-lg text-primary">Focus mode overlay</span>
                  </div>
                  <button aria-checked={focusMode} className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${focusMode ? 'bg-secondary' : 'bg-surface-container-highest'}`} role="switch" type="button">
                    <span aria-hidden="true" className={`pointer-events-none inline-block h-5 w-5 transform rounded-full shadow ring-0 transition duration-200 ease-in-out ${focusMode ? 'translate-x-5 bg-on-secondary' : 'translate-x-0 bg-on-surface-variant'}`}></span>
                  </button>
                </div>

                <div className="flex items-center justify-between group cursor-pointer" onClick={() => setVinylTheme(!vinylTheme)}>
                  <div className="flex items-center gap-4">
                    <span className="material-symbols-outlined text-on-surface-variant group-hover:text-primary transition-colors">album</span>
                    <span className="font-body-lg text-body-lg text-primary">Vinyl music player</span>
                  </div>
                  <button aria-checked={vinylTheme} className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${vinylTheme ? 'bg-secondary' : 'bg-surface-container-highest'}`} role="switch" type="button">
                    <span aria-hidden="true" className={`pointer-events-none inline-block h-5 w-5 transform rounded-full shadow ring-0 transition duration-200 ease-in-out ${vinylTheme ? 'translate-x-5 bg-on-secondary' : 'translate-x-0 bg-on-surface-variant'}`}></span>
                  </button>
                </div>

                {deferredPrompt && (
                  <div className="flex items-center justify-between group cursor-pointer" onClick={() => deferredPrompt.prompt()}>
                    <div className="flex items-center gap-4">
                      <span className="material-symbols-outlined text-on-surface-variant group-hover:text-primary transition-colors">install_mobile</span>
                      <span className="font-body-lg text-body-lg text-primary">Install App</span>
                    </div>
                    <button className="px-4 py-1.5 bg-white/10 hover:bg-white/20 text-primary rounded-xl transition-colors text-sm font-medium border border-white/10">Install</button>
                  </div>
                )}
              </div>
            </section>
            <section>
              <label className="block font-label-caps text-label-caps text-on-surface-variant mb-stack-sm ml-1">Appearance</label>
              <div className="bg-surface-container-high/30 rounded-2xl p-glass-padding border border-white/5 flex flex-col gap-6">
                
                <div className="flex flex-col gap-2">
                  <span className="font-body-lg text-body-lg text-primary">Theme / Accent Color</span>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <select 
                        value={theme} 
                        onChange={(e) => setTheme(e.target.value)} 
                        className="w-full appearance-none bg-surface-container-highest/50 border border-white/10 rounded-xl py-3 px-4 font-body-md text-body-md text-primary focus:outline-none focus:border-white/30 backdrop-blur-md cursor-pointer transition-colors"
                      >
                        <option className="bg-surface-container-highest text-primary" value="default">Default Dark</option>
                        <option className="bg-surface-container-highest text-primary" value="ocean">Deep Ocean</option>
                        <option className="bg-surface-container-highest text-primary" value="ember">Warm Ember</option>
                        <option className="bg-surface-container-highest text-primary" value="custom">Custom Color...</option>
                      </select>
                      <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-4 text-on-surface-variant">
                        <span className="material-symbols-outlined text-[20px]">expand_more</span>
                      </div>
                    </div>
                    {theme === 'custom' && (
                      <input 
                        type="color" 
                        value={customColor} 
                        onChange={(e) => setCustomColor(e.target.value)}
                        className="h-12 w-12 p-1 rounded-xl bg-surface-container-highest/50 border border-white/10 cursor-pointer"
                        title="Choose custom color"
                      />
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="font-body-lg text-body-lg text-primary">Background Scene</span>
                  <div className="relative">
                    <select 
                      value={backgroundType} 
                      onChange={(e) => setBackgroundType(e.target.value)} 
                      className="w-full appearance-none bg-surface-container-highest/50 border border-white/10 rounded-xl py-3 px-4 font-body-md text-body-md text-primary focus:outline-none focus:border-white/30 backdrop-blur-md cursor-pointer transition-colors"
                    >
                      <option className="bg-surface-container-highest text-primary" value="none">None</option>
                      <option className="bg-surface-container-highest text-primary" value="aurora">Aurora Flow</option>
                      <option className="bg-surface-container-highest text-primary" value="matrix">Digital Grid</option>
                      <option className="bg-surface-container-highest text-primary" value="breathe">Pulsing Breathe</option>
                    </select>
                    <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-4 text-on-surface-variant">
                      <span className="material-symbols-outlined text-[20px]">expand_more</span>
                    </div>
                  </div>
                </div>

              </div>
            </section>

            <section>
              <label className="block font-label-caps text-label-caps text-on-surface-variant mb-stack-sm ml-1">Database Storage</label>
              <div className="bg-surface-container-high/30 rounded-2xl p-glass-padding border border-white/5 flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => setStorageMode('local')}
                    aria-pressed={storageMode === 'local'}
                    className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border text-left transition-colors ${
                      storageMode === 'local'
                        ? 'bg-white/15 border-primary/50 text-primary'
                        : 'bg-surface-container-highest/30 border-white/10 text-on-surface-variant hover:bg-white/10 hover:text-primary'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span className="material-symbols-outlined text-[20px]">computer</span>
                      <span className="font-body-md text-body-md font-medium">Local (On This Computer)</span>
                    </div>
                    {storageMode === 'local' && (
                      <span className="material-symbols-outlined text-[18px] text-primary">check_circle</span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setStorageMode('cloud')}
                    aria-pressed={storageMode === 'cloud'}
                    className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border text-left transition-colors ${
                      storageMode === 'cloud'
                        ? 'bg-white/15 border-primary/50 text-primary'
                        : 'bg-surface-container-highest/30 border-white/10 text-on-surface-variant hover:bg-white/10 hover:text-primary'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span className="material-symbols-outlined text-[20px]">cloud</span>
                      <span className="font-body-md text-body-md font-medium">Cloud (Convex)</span>
                    </div>
                    {storageMode === 'cloud' && (
                      <span className="material-symbols-outlined text-[18px] text-primary">check_circle</span>
                    )}
                  </button>
                </div>

                <p className="text-xs text-on-surface-variant leading-relaxed">
                  {storageMode === 'local'
                    ? 'Stats stay in this browser (IndexedDB + localStorage) with zero cloud usage.'
                    : user
                      ? 'Syncing daily focus stats with your signed-in Convex account.'
                      : 'Sign in via the bottom-right menu to sync stats with Convex cloud.'}
                </p>

                <div className="pt-2 border-t border-white/5 flex flex-col gap-2">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={handleExportJson}
                      className="flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-primary text-xs font-medium border border-white/10 transition-colors"
                    >
                      <span className="material-symbols-outlined text-[16px]">download</span>
                      <span>Export JSON Backup</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => importFileInputRef.current?.click()}
                      className="flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-primary text-xs font-medium border border-white/10 transition-colors"
                    >
                      <span className="material-symbols-outlined text-[16px]">upload</span>
                      <span>Import JSON</span>
                    </button>
                  </div>
                  <input
                    ref={importFileInputRef}
                    type="file"
                    accept=".json,.jsonl,application/json"
                    onChange={handleImportJson}
                    className="hidden"
                  />
                  {backupNotice && (
                    <p className={`text-xs ${backupNotice.type === 'error' ? 'text-error' : 'text-primary/90'}`}>
                      {backupNotice.text}
                    </p>
                  )}
                </div>
              </div>
            </section>
        </div>
      </aside>

      {/* Keyboard Shortcuts Overlay */}
      {showShortcuts && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={() => setShowShortcuts(false)}>
          <div className="glass-panel rounded-2xl p-6 shadow-2xl border border-white/20 animate-fade-in max-w-sm w-full mx-4" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-5">
              <h3 className="font-h2 text-h2 text-primary">Keyboard Shortcuts</h3>
              <button onClick={() => setShowShortcuts(false)} className="text-on-surface-variant hover:text-primary transition-colors">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <div className="space-y-3">
              {[
                ['Space', 'Play / Pause'],
                ['R', 'Reset timer'],
                ['F', 'Toggle fullscreen'],
                ['1', 'Focus mode'],
                ['2', 'Break mode'],
                ['3', 'Stopwatch mode'],
                ['0', 'Home'],
                ['?', 'Show shortcuts'],
              ].map(([key, desc]) => (
                <div key={key} className="flex justify-between items-center">
                  <span className="text-sm text-on-surface-variant">{desc}</span>
                  <kbd className="px-2.5 py-1 rounded-lg bg-white/10 text-primary text-xs font-mono border border-white/20 min-w-[36px] text-center">{key}</kbd>
                </div>
              ))}
            </div>
            <p className="text-[10px] text-on-surface-variant mt-4 text-center opacity-60">Press ? to toggle this overlay</p>
          </div>
        </div>
      )}
    </>
  );
}
export default App;
