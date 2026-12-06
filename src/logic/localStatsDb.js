export const LOCAL_STATS_DB_NAME = 'focus10010_local_db';
export const LOCAL_STATS_STORE_NAME = 'stats';
export const LOCAL_STATS_KEY_PATH = 'date';
export const LOCAL_STATS_MIRROR_KEY = 'focus10010_local_stats_v1';
export const LEGACY_TIMER_STATE_KEY = 'focusTimerState';
export const LOCAL_STATS_UPDATED_EVENT = 'focus10010:local-stats-updated';

const DB_VERSION = 1;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const listeners = new Set();
let storageEventBound = false;
let dbPromise = null;
let cachedIdbFactory = null;
let writeQueue = Promise.resolve();
// Tracks the exact focusTimerState JSON present when an explicit 'replace' import runs,
// so immediate reads do not resurrect pre-replace legacy state before the timer changes it.
let suppressedLegacySnapshot = null;

function withWriteLock(fn) {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.catch(() => {});
    return next;
}

function getSafeLocalStorage() {
    try {
        return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
        return null;
    }
}

function getIndexedDbFactory() {
    try {
        return typeof globalThis !== 'undefined' && globalThis.indexedDB
            ? globalThis.indexedDB
            : null;
    } catch {
        return null;
    }
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidDateStr(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return false;
    }
    const [year, month, day] = date.split('-').map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }
    const dt = new Date(0);
    dt.setUTCFullYear(year, month - 1, day);
    return (
        dt.getUTCFullYear() === year &&
        dt.getUTCMonth() === month - 1 &&
        dt.getUTCDate() === day
    );
}

function cloneTags(tags) {
    const clean = {};
    if (!isPlainObject(tags)) return clean;
    for (const [key, val] of Object.entries(tags)) {
        if (UNSAFE_KEYS.has(key)) continue;
        if (isNonNegativeFiniteNumber(val)) {
            clean[key] = val;
        }
    }
    return clean;
}

function cloneStatRecord(record) {
    return {
        date: record.date,
        totalMs: record.totalMs,
        laps: [...record.laps],
        tags: cloneTags(record.tags)
    };
}

/**
 * Validates and normalizes user/import input into { date, totalMs, laps, tags }.
 */
function validateStatInput(raw, { requireTotalMs = false, overrideDate } = {}) {
    if (!isPlainObject(raw)) {
        throw new Error('Stat entry must be an object.');
    }

    const date = overrideDate !== undefined ? overrideDate : raw.date;
    if (overrideDate !== undefined && raw.date !== undefined && raw.date !== overrideDate) {
        throw new Error(`Stat entry date "${raw.date}" does not match key "${overrideDate}".`);
    }
    if (!isValidDateStr(date)) {
        throw new Error(`Invalid date "${String(date)}". Expected YYYY-MM-DD.`);
    }

    let totalMs;
    if (raw.totalMs === undefined || raw.totalMs === null) {
        if (requireTotalMs) {
            throw new Error(`Missing numeric "totalMs" for date ${date}.`);
        }
        totalMs = 0;
    } else if (isNonNegativeFiniteNumber(raw.totalMs)) {
        totalMs = raw.totalMs;
    } else {
        throw new Error(`Invalid "totalMs" for date ${date}. Expected a non-negative finite number.`);
    }

    let laps;
    if (raw.laps === undefined || raw.laps === null) {
        laps = [];
    } else if (Array.isArray(raw.laps)) {
        for (let i = 0; i < raw.laps.length; i++) {
            if (!isNonNegativeFiniteNumber(raw.laps[i])) {
                throw new Error(`Invalid lap value at index ${i} for date ${date}. Expected non-negative numbers.`);
            }
        }
        laps = [...raw.laps];
    } else {
        throw new Error(`Invalid "laps" for date ${date}. Expected an array of non-negative numbers.`);
    }

    const tags = {};
    if (raw.tags !== undefined && raw.tags !== null) {
        if (!isPlainObject(raw.tags)) {
            throw new Error(`Invalid "tags" for date ${date}. Expected an object mapping tag names to durations.`);
        }
        for (const [tag, duration] of Object.entries(raw.tags)) {
            if (!isNonNegativeFiniteNumber(duration)) {
                throw new Error(`Invalid duration for tag "${tag}" on date ${date}. Expected a non-negative finite number.`);
            }
            if (!UNSAFE_KEYS.has(tag)) {
                tags[tag] = duration;
            }
        }
    }

    return { date, totalMs, laps, tags };
}

/**
 * Defensive sanitizer when reading previously stored data from IndexedDB or localStorage.
 */
function sanitizeStoredRecord(raw, overrideDate) {
    if (!isPlainObject(raw)) return null;
    const date = overrideDate !== undefined ? overrideDate : raw.date;
    if (!isValidDateStr(date)) return null;

    const totalMs = isNonNegativeFiniteNumber(raw.totalMs) ? raw.totalMs : 0;
    const laps = Array.isArray(raw.laps)
        ? raw.laps.filter(isNonNegativeFiniteNumber)
        : [];
    const tags = cloneTags(raw.tags);

    return { date, totalMs, laps, tags };
}

function areStatRecordsEqual(a, b) {
    if (!a || !b) return false;
    if (a.date !== b.date || a.totalMs !== b.totalMs) return false;
    if (a.laps.length !== b.laps.length) return false;
    for (let i = 0; i < a.laps.length; i++) {
        if (a.laps[i] !== b.laps[i]) return false;
    }
    const aKeys = Object.keys(a.tags);
    const bKeys = Object.keys(b.tags);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
        if (!Object.hasOwn(b.tags, key) || a.tags[key] !== b.tags[key]) {
            return false;
        }
    }
    return true;
}

function areStatListsEqual(listA, listB) {
    if (listA.length !== listB.length) return false;
    for (let i = 0; i < listA.length; i++) {
        if (!areStatRecordsEqual(listA[i], listB[i])) return false;
    }
    return true;
}

function sortStatsDesc(records) {
    return [...records].sort((a, b) => b.date.localeCompare(a.date));
}

function mergeStatRecords(existing, incoming) {
    if (!existing) {
        return cloneStatRecord(incoming);
    }

    const totalMs = Math.max(existing.totalMs, incoming.totalMs);

    let laps;
    if (incoming.laps.length > existing.laps.length) {
        laps = [...incoming.laps];
    } else if (incoming.laps.length < existing.laps.length) {
        laps = [...existing.laps];
    } else if (incoming.totalMs > existing.totalMs && incoming.laps.length > 0) {
        laps = [...incoming.laps];
    } else {
        laps = [...existing.laps];
    }

    const tags = cloneTags(existing.tags);
    for (const [tag, duration] of Object.entries(incoming.tags)) {
        if (UNSAFE_KEYS.has(tag)) continue;
        tags[tag] = Math.max(tags[tag] || 0, duration);
    }

    return {
        date: existing.date,
        totalMs,
        laps,
        tags
    };
}

function dedupeSanitizedRecords(entries) {
    const byDate = new Map();
    for (const entry of entries) {
        const existing = byDate.get(entry.date);
        byDate.set(entry.date, existing ? mergeStatRecords(existing, entry) : cloneStatRecord(entry));
    }
    return sortStatsDesc(Array.from(byDate.values()));
}

function readMirrorRaw() {
    const ls = getSafeLocalStorage();
    if (!ls) return { present: false, records: [] };

    let raw;
    try {
        raw = ls.getItem(LOCAL_STATS_MIRROR_KEY);
    } catch {
        return { present: false, records: [] };
    }
    if (raw === null) return { present: false, records: [] };

    try {
        const parsed = JSON.parse(raw);
        const list = [];
        if (Array.isArray(parsed)) {
            for (const item of parsed) {
                const clean = sanitizeStoredRecord(item);
                if (clean) list.push(clean);
            }
        } else if (isPlainObject(parsed)) {
            if (Array.isArray(parsed.stats)) {
                for (const item of parsed.stats) {
                    const clean = sanitizeStoredRecord(item);
                    if (clean) list.push(clean);
                }
            } else {
                for (const [key, item] of Object.entries(parsed)) {
                    const clean = sanitizeStoredRecord(item, key);
                    if (clean) list.push(clean);
                }
            }
        }
        return { present: true, records: dedupeSanitizedRecords(list) };
    } catch {
        return { present: true, records: [] };
    }
}

function writeMirror(records) {
    const ls = getSafeLocalStorage();
    if (!ls) return;
    try {
        ls.setItem(LOCAL_STATS_MIRROR_KEY, JSON.stringify(sortStatsDesc(records)));
    } catch (err) {
        console.warn('[localStatsDb] Failed to write localStorage mirror:', err);
    }
}

async function openDb() {
    const idb = getIndexedDbFactory();
    if (!idb) {
        dbPromise = null;
        cachedIdbFactory = null;
        return null;
    }

    if (cachedIdbFactory === idb && dbPromise) {
        return dbPromise;
    }

    cachedIdbFactory = idb;
    dbPromise = new Promise((resolve) => {
        try {
            const request = idb.open(LOCAL_STATS_DB_NAME, DB_VERSION);

            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(LOCAL_STATS_STORE_NAME)) {
                    db.createObjectStore(LOCAL_STATS_STORE_NAME, { keyPath: LOCAL_STATS_KEY_PATH });
                }
            };

            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => {
                    try {
                        db.close();
                    } catch {
                        // Ignore close errors
                    }
                    if (cachedIdbFactory === idb) {
                        dbPromise = null;
                    }
                };
                db.onclose = () => {
                    if (cachedIdbFactory === idb) {
                        dbPromise = null;
                    }
                };
                resolve(db);
            };

            request.onerror = () => {
                if (cachedIdbFactory === idb) {
                    dbPromise = null;
                }
                resolve(null);
            };

            request.onblocked = () => {
                if (cachedIdbFactory === idb) {
                    dbPromise = null;
                }
                resolve(null);
            };
        } catch {
            if (cachedIdbFactory === idb) {
                dbPromise = null;
            }
            resolve(null);
        }
    });

    return dbPromise;
}

async function idbReadAll(db) {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction([LOCAL_STATS_STORE_NAME], 'readonly');
            const store = tx.objectStore(LOCAL_STATS_STORE_NAME);
            const rawResults = [];
            let settled = false;

            const finish = (records) => {
                if (settled) return;
                settled = true;
                resolve(records);
            };

            tx.onerror = () => finish(null);
            tx.onabort = () => finish(null);

            if (typeof store.getAll === 'function') {
                const req = store.getAll();
                req.onsuccess = () => {
                    const rows = Array.isArray(req.result) ? req.result : [];
                    for (const row of rows) {
                        const clean = sanitizeStoredRecord(row);
                        if (clean) rawResults.push(clean);
                    }
                    finish(dedupeSanitizedRecords(rawResults));
                };
                req.onerror = () => finish(null);
            } else {
                const req = store.openCursor();
                req.onsuccess = () => {
                    const cursor = req.result;
                    if (cursor) {
                        const clean = sanitizeStoredRecord(cursor.value);
                        if (clean) rawResults.push(clean);
                        cursor.continue();
                    } else {
                        finish(dedupeSanitizedRecords(rawResults));
                    }
                };
                req.onerror = () => finish(null);
            }
        } catch {
            resolve(null);
        }
    });
}

async function idbPutRecords(db, records) {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction([LOCAL_STATS_STORE_NAME], 'readwrite');
            const store = tx.objectStore(LOCAL_STATS_STORE_NAME);

            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);

            for (const record of records) {
                store.put(cloneStatRecord(record));
            }
        } catch {
            resolve(false);
        }
    });
}

async function idbReplaceAll(db, records) {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction([LOCAL_STATS_STORE_NAME], 'readwrite');
            const store = tx.objectStore(LOCAL_STATS_STORE_NAME);

            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);

            store.clear();
            for (const record of records) {
                store.put(cloneStatRecord(record));
            }
        } catch {
            resolve(false);
        }
    });
}

async function readAllRecordsUnlocked() {
    const { present: mirrorPresent, records: mirrorRecords } = readMirrorRaw();
    const db = await openDb();
    if (!db) {
        return mirrorRecords;
    }

    const idbRecords = await idbReadAll(db);
    if (idbRecords === null) {
        return mirrorRecords;
    }

    if (idbRecords.length === 0 && mirrorRecords.length > 0) {
        await idbPutRecords(db, mirrorRecords);
        return mirrorRecords;
    }

    if (idbRecords.length > 0 && !mirrorPresent) {
        writeMirror(idbRecords);
    }

    return idbRecords;
}

async function persistRecordsUnlocked(allRecords, { replace = false, changedRecords = null } = {}) {
    const sorted = sortStatsDesc(allRecords.map(cloneStatRecord));
    writeMirror(sorted);

    const db = await openDb();
    if (db) {
        if (replace) {
            await idbReplaceAll(db, sorted);
        } else {
            const targets = changedRecords ? changedRecords.map(cloneStatRecord) : sorted;
            if (targets.length > 0) {
                await idbPutRecords(db, targets);
            }
        }
    }

    return sorted;
}

function parseLegacyTimerStateCandidate({ respectSuppress = false } = {}) {
    const ls = getSafeLocalStorage();
    if (!ls) return null;

    let raw;
    try {
        raw = ls.getItem(LEGACY_TIMER_STATE_KEY);
    } catch {
        return null;
    }
    if (!raw) return null;

    if (respectSuppress && suppressedLegacySnapshot !== null && raw === suppressedLegacySnapshot) {
        try {
            if (ls.getItem(LOCAL_STATS_MIRROR_KEY) !== null) {
                return null;
            }
        } catch {
            return null;
        }
    }

    if (!respectSuppress) {
        suppressedLegacySnapshot = null;
    }

    try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed) || !isValidDateStr(parsed.currentDate)) {
            return null;
        }
        const dailyTotal = isNonNegativeFiniteNumber(parsed.dailyTotal) ? parsed.dailyTotal : 0;
        const laps = Array.isArray(parsed.laps)
            ? parsed.laps.filter(isNonNegativeFiniteNumber)
            : [];
        if (!(dailyTotal > 0 || laps.length > 0)) {
            return null;
        }
        const tags = cloneTags(parsed.tags);
        return {
            date: parsed.currentDate,
            totalMs: dailyTotal,
            laps,
            tags
        };
    } catch {
        return null;
    }
}

async function seedFromLegacyUnlocked({ respectSuppress = false } = {}) {
    const candidate = parseLegacyTimerStateCandidate({ respectSuppress });
    if (!candidate) return null;

    if (!respectSuppress) {
        suppressedLegacySnapshot = null;
    }

    const existingRecords = await readAllRecordsUnlocked();
    const index = existingRecords.findIndex((item) => item.date === candidate.date);
    const existing = index >= 0 ? existingRecords[index] : null;
    const merged = mergeStatRecords(existing, candidate);

    if (existing && areStatRecordsEqual(existing, merged)) {
        return cloneStatRecord(existing);
    }

    const nextRecords = [...existingRecords];
    if (index >= 0) {
        nextRecords[index] = merged;
    } else {
        nextRecords.push(merged);
    }

    await persistRecordsUnlocked(nextRecords, { changedRecords: [merged] });
    notifySubscribers({ type: 'seed', dates: [merged.date] });
    return cloneStatRecord(merged);
}

function invokeListeners(detail) {
    for (const cb of Array.from(listeners)) {
        try {
            cb(detail);
        } catch (err) {
            console.error('[localStatsDb] Subscriber callback error:', err);
        }
    }
}

function notifySubscribers(detail) {
    invokeListeners(detail);
    if (
        typeof window !== 'undefined' &&
        typeof window.dispatchEvent === 'function' &&
        typeof CustomEvent === 'function'
    ) {
        window.dispatchEvent(new CustomEvent(LOCAL_STATS_UPDATED_EVENT, { detail }));
    }
}

function handleWindowStorageEvent(event) {
    if (
        event &&
        event.key !== null &&
        event.key !== LOCAL_STATS_MIRROR_KEY &&
        event.key !== LEGACY_TIMER_STATE_KEY
    ) {
        return;
    }
    invokeListeners({ type: 'storage', key: event ? event.key : null });
}

/**
 * Seeds or merges focusTimerState from localStorage into localStatsDb so rollover never drops progress.
 */
export async function seedFromLegacyTimerState() {
    return withWriteLock(() => seedFromLegacyUnlocked({ respectSuppress: false }));
}

/**
 * Returns all locally stored daily stats sorted descending by date (newest first),
 * ensuring any legacy/current focusTimerState progress is merged first.
 */
export async function getAllLocalStats() {
    return withWriteLock(async () => {
        await seedFromLegacyUnlocked({ respectSuppress: true });
        const records = await readAllRecordsUnlocked();
        return sortStatsDesc(records).map(cloneStatRecord);
    });
}

/**
 * Returns the daily stat record for a specific YYYY-MM-DD date, or null if not found.
 */
export async function getLocalStatByDate(date) {
    if (!isValidDateStr(date)) return null;
    return withWriteLock(async () => {
        await seedFromLegacyUnlocked({ respectSuppress: true });
        const records = await readAllRecordsUnlocked();
        const found = records.find((item) => item.date === date);
        return found ? cloneStatRecord(found) : null;
    });
}

/**
 * Inserts or updates a daily stat record in both IndexedDB and the localStorage mirror.
 * Skips no-op writes when values already match. Unless `force` is true, merges safely with existing data.
 */
export async function upsertLocalStat({ date, totalMs, laps, tags, force = false } = {}) {
    const normalized = validateStatInput(
        { date, totalMs, laps, tags },
        { requireTotalMs: false }
    );

    return withWriteLock(async () => {
        const existingRecords = await readAllRecordsUnlocked();
        const index = existingRecords.findIndex((item) => item.date === normalized.date);
        const existing = index >= 0 ? existingRecords[index] : null;

        const nextRecord = force
            ? cloneStatRecord(normalized)
            : mergeStatRecords(existing, normalized);

        if (existing && areStatRecordsEqual(existing, nextRecord)) {
            return cloneStatRecord(existing);
        }

        const nextRecords = [...existingRecords];
        if (index >= 0) {
            nextRecords[index] = nextRecord;
        } else {
            nextRecords.push(nextRecord);
        }

        await persistRecordsUnlocked(nextRecords, { changedRecords: [nextRecord] });
        notifySubscribers({ type: 'upsert', dates: [nextRecord.date] });
        return cloneStatRecord(nextRecord);
    });
}

/**
 * Subscribes to local stats DB updates (in-tab mutations and cross-tab storage events).
 * Returns an unsubscribe function.
 */
export function subscribeLocalStats(callback) {
    if (typeof callback !== 'function') {
        return () => {};
    }
    listeners.add(callback);

    if (
        !storageEventBound &&
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
    ) {
        window.addEventListener('storage', handleWindowStorageEvent);
        storageEventBound = true;
    }

    return () => {
        listeners.delete(callback);
        if (
            listeners.size === 0 &&
            storageEventBound &&
            typeof window !== 'undefined' &&
            typeof window.removeEventListener === 'function'
        ) {
            window.removeEventListener('storage', handleWindowStorageEvent);
            storageEventBound = false;
        }
    };
}

/**
 * Serializes local daily stats (or a provided entries array) into a pretty-printed JSON backup string.
 */
export function exportLocalStatsJson(entriesOptional) {
    let entries;
    if (entriesOptional !== undefined && entriesOptional !== null) {
        if (!Array.isArray(entriesOptional)) {
            throw new Error('exportLocalStatsJson expects an array of stat entries when provided.');
        }
        const validated = entriesOptional.map((entry) =>
            validateStatInput(entry, { requireTotalMs: false })
        );
        entries = dedupeSanitizedRecords(validated);
    } else {
        const { records } = readMirrorRaw();
        const legacy = parseLegacyTimerStateCandidate({ respectSuppress: true });
        entries = legacy ? dedupeSanitizedRecords([...records, legacy]) : records;
    }

    const payload = {
        version: 1,
        app: 'Focus10010',
        exportedAt: new Date().toISOString(),
        stats: entries.map(cloneStatRecord)
    };

    return JSON.stringify(payload, null, 2);
}

function tryParseJsonLines(text) {
    const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === 0) {
        return null;
    }
    return lines.map((line) => JSON.parse(line));
}

/**
 * Parses and normalizes JSON or Convex JSONL export payloads into sanitized stat records.
 */
export function parseImportStatEntries(jsonTextOrObj) {
    let parsed = jsonTextOrObj;
    if (typeof jsonTextOrObj === 'string') {
        try {
            parsed = JSON.parse(jsonTextOrObj);
        } catch (jsonErr) {
            try {
                parsed = tryParseJsonLines(jsonTextOrObj);
            } catch {
                throw new Error(`Invalid JSON payload: ${jsonErr.message}`, { cause: jsonErr });
            }
        }
    }

    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Import payload must be a JSON string, array, or object.');
    }

    let rawEntries = [];
    if (Array.isArray(parsed)) {
        rawEntries = parsed.map((item) => validateStatInput(item, { requireTotalMs: true }));
    } else if ('stats' in parsed) {
        if (!Array.isArray(parsed.stats)) {
            throw new Error('Invalid import payload: "stats" must be an array.');
        }
        rawEntries = parsed.stats.map((item) => validateStatInput(item, { requireTotalMs: true }));
    } else if ('version' in parsed || 'app' in parsed || 'exportedAt' in parsed) {
        throw new Error('Invalid import payload: missing "stats" array.');
    } else {
        for (const [dateKey, entryValue] of Object.entries(parsed)) {
            rawEntries.push(
                validateStatInput(entryValue, { requireTotalMs: true, overrideDate: dateKey })
            );
        }
    }

    return dedupeSanitizedRecords(rawEntries);
}

/**
 * Parses, validates, and imports daily stats JSON/objects in 'merge' or 'replace' mode.
 * Returns { importedCount, totalCount } and notifies subscribers.
 */
export async function importLocalStatsJson(jsonTextOrObj, options = {}) {
    const { mode = 'merge' } = options || {};
    if (mode !== 'merge' && mode !== 'replace') {
        throw new Error(`Invalid import mode "${mode}". Expected "merge" or "replace".`);
    }

    const incomingEntries = parseImportStatEntries(jsonTextOrObj);

    return withWriteLock(async () => {
        const existingRecords = await readAllRecordsUnlocked();

        if (mode === 'replace') {
            const nextRecords = sortStatsDesc(incomingEntries.map(cloneStatRecord));
            const ls = getSafeLocalStorage();
            try {
                suppressedLegacySnapshot = ls ? ls.getItem(LEGACY_TIMER_STATE_KEY) : null;
            } catch {
                suppressedLegacySnapshot = null;
            }

            await persistRecordsUnlocked(nextRecords, { replace: true });
            notifySubscribers({
                type: 'import',
                mode: 'replace',
                dates: nextRecords.map((r) => r.date)
            });

            return {
                importedCount: incomingEntries.length,
                totalCount: nextRecords.length
            };
        }

        const recordMap = new Map(existingRecords.map((rec) => [rec.date, rec]));
        const changedRecords = [];

        for (const incoming of incomingEntries) {
            const existing = recordMap.get(incoming.date) || null;
            const merged = mergeStatRecords(existing, incoming);
            if (!existing || !areStatRecordsEqual(existing, merged)) {
                recordMap.set(merged.date, merged);
                changedRecords.push(merged);
            }
        }

        const nextRecords = sortStatsDesc(Array.from(recordMap.values()));
        if (changedRecords.length > 0) {
            await persistRecordsUnlocked(nextRecords, { changedRecords });
            notifySubscribers({
                type: 'import',
                mode: 'merge',
                dates: changedRecords.map((r) => r.date)
            });
        } else if (!areStatListsEqual(existingRecords, nextRecords)) {
            await persistRecordsUnlocked(nextRecords);
        }

        return {
            importedCount: incomingEntries.length,
            totalCount: nextRecords.length
        };
    });
}
