export const STORAGE_MODE_KEY = 'flocus-storage-mode';
export const STORAGE_MODES = Object.freeze({
    LOCAL: 'local',
    CLOUD: 'cloud'
});

const storageModeListeners = new Set();
let storageEventBound = false;

function getSafeLocalStorage() {
    try {
        return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
        return null;
    }
}

function isValidStorageMode(mode) {
    return mode === STORAGE_MODES.LOCAL || mode === STORAGE_MODES.CLOUD;
}

function notifyStorageModeListeners(mode) {
    for (const listener of Array.from(storageModeListeners)) {
        try {
            listener(mode);
        } catch (err) {
            console.error('[Storage] Storage mode listener error:', err);
        }
    }
}

function handleWindowStorageEvent(event) {
    if (event && event.key !== null && event.key !== STORAGE_MODE_KEY) return;
    notifyStorageModeListeners(getStorageMode());
}

/**
 * Reads the persisted storage mode ('local' | 'cloud'), defaulting to 'cloud' when unset or invalid.
 */
export function getStorageMode() {
    const ls = getSafeLocalStorage();
    if (!ls) return STORAGE_MODES.CLOUD;
    try {
        const value = ls.getItem(STORAGE_MODE_KEY);
        return isValidStorageMode(value) ? value : STORAGE_MODES.CLOUD;
    } catch {
        return STORAGE_MODES.CLOUD;
    }
}

/**
 * Validates and persists storage mode ('local' | 'cloud'), then notifies subscribed listeners.
 */
export function setStorageMode(mode) {
    if (!isValidStorageMode(mode)) {
        throw new Error(`Invalid storage mode "${mode}". Expected "local" or "cloud".`);
    }
    const ls = getSafeLocalStorage();
    if (ls) {
        ls.setItem(STORAGE_MODE_KEY, mode);
    }
    notifyStorageModeListeners(mode);
    return mode;
}

/**
 * Subscribes to storage mode changes (in-tab updates and cross-tab storage events).
 * Returns an unsubscribe function.
 */
export function subscribeStorageMode(cb) {
    if (typeof cb !== 'function') {
        return () => {};
    }
    storageModeListeners.add(cb);

    if (
        !storageEventBound &&
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
    ) {
        window.addEventListener('storage', handleWindowStorageEvent);
        storageEventBound = true;
    }

    return () => {
        storageModeListeners.delete(cb);
        if (
            storageModeListeners.size === 0 &&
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
 * A generic Storage interface so we can easily swap between LocalStorage and Firebase.
 */
class StorageService {
    constructor() {
        this.provider = new LocalStorageProvider();
        // To switch to Firebase later:
        // this.provider = new FirebaseProvider();
    }

    async getSettings() {
        return this.provider.get('settings') || {};
    }

    async saveSettings(settings) {
        return this.provider.set('settings', settings);
    }

    async getTodos() {
        return this.provider.get('todos') || [];
    }

    async saveTodos(todos) {
        return this.provider.set('todos', todos);
    }

    async getStats() {
        const defaultStats = {
            totalFocusSeconds: 0,
            sessionsCompleted: 0,
            tasksCompleted: 0,
            streakDays: 0,
            lastActiveDate: null
        };
        return this.provider.get('stats') || defaultStats;
    }

    async saveStats(stats) {
        return this.provider.set('stats', stats);
    }

    getStorageMode() {
        return getStorageMode();
    }

    setStorageMode(mode) {
        return setStorageMode(mode);
    }

    subscribeStorageMode(cb) {
        return subscribeStorageMode(cb);
    }
}

class LocalStorageProvider {
    async get(key) {
        const data = localStorage.getItem(key);
        try {
            return data ? JSON.parse(data) : null;
        } catch (e) {
            return null;
        }
    }

    async set(key, value) {
        localStorage.setItem(key, JSON.stringify(value));
    }
}

// Stub for Firebase to be implemented later
class FirebaseProvider {
    async get(key) {
        // TODO: Implement Firestore fetching
        return null;
    }

    async set(key, value) {
        // TODO: Implement Firestore saving
    }
}

export const storage = new StorageService();
