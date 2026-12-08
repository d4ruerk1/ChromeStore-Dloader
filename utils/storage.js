// SPDX-License-Identifier: GPL-3.0
/**
 * Local storage abstraction for settings, download state, and chunk persistence
 * (chrome.storage.local + IndexedDB + optional OPFS). Zero external transmission.
 */
import { ext, callApi } from './compat.js';

export const SETTINGS_KEY = 'dloader_settings';
export const DOWNLOADS_KEY = 'dloader_downloads';

export const DEFAULT_SETTINGS = Object.freeze({
  isInterceptionEnabled: true,
  isMediaSnifferEnabled: false,
  tosAccepted: false,
  onboardingDismissed: false,
  connectionsMode: 'auto',
  maxConnections: 8,
  maxConcurrentDownloads: 3,
  downloadLimitKbps: 0,
  torrentMaxUploadKbps: 0,
  torrentStopSeedingOnComplete: true,
  disableNativeShelf: true,
  language: 'auto'
});

/**
 * Normalizes a speed limit (KB/s): any value <= 0, empty, NaN, or 'auto' becomes 0 (Auto).
 * @param {number|string|null|undefined} val
 * @returns {number}
 */
export function normalizeSpeedLimit(val) {
  if (val === null || val === undefined || val === '' || String(val).toLowerCase() === 'auto') {
    return 0;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1000000, Math.round(n));
}

/**
 * Normalizes connections mode to 'auto', 4, 8, or 12.
 * @param {string|number} val
 * @returns {'auto'|4|8|12}
 */
export function normalizeConnectionsMode(val) {
  if (String(val).toLowerCase() === 'auto') return 'auto';
  const n = Number(val);
  if (n === 4 || n === 8 || n === 12) return n;
  return 'auto';
}

/**
 * Reads settings merged with DEFAULT_SETTINGS.
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function getSettings() {
  if (!ext?.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  const data = await callApi(ext.storage.local, 'get', SETTINGS_KEY);
  const stored = data?.[SETTINGS_KEY] || {};
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  merged.connectionsMode = normalizeConnectionsMode(merged.connectionsMode);
  merged.downloadLimitKbps = normalizeSpeedLimit(merged.downloadLimitKbps);
  merged.torrentMaxUploadKbps = normalizeSpeedLimit(merged.torrentMaxUploadKbps);
  merged.torrentStopSeedingOnComplete = true;
  return merged;
}

/**
 * Saves partial settings to chrome.storage.local.
 * @param {Partial<typeof DEFAULT_SETTINGS>} partial
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  next.connectionsMode = normalizeConnectionsMode(next.connectionsMode);
  next.maxConnections = next.connectionsMode === 'auto' ? 8 : next.connectionsMode;
  next.maxConcurrentDownloads = Math.min(8, Math.max(1, Number(next.maxConcurrentDownloads) || 3));
  next.downloadLimitKbps = normalizeSpeedLimit(next.downloadLimitKbps);
  next.torrentMaxUploadKbps = normalizeSpeedLimit(next.torrentMaxUploadKbps);
  // Always stop seeding at 100%
  next.torrentStopSeedingOnComplete = true;
  if (ext?.storage?.local) {
    await callApi(ext.storage.local, 'set', { [SETTINGS_KEY]: next });
  }
  return next;
}

/**
 * Returns all persisted download entries ordered newest first.
 * @returns {Promise<Array<object>>}
 */
export async function getDownloads() {
  if (!ext?.storage?.local) return [];
  const data = await callApi(ext.storage.local, 'get', DOWNLOADS_KEY);
  const list = data?.[DOWNLOADS_KEY];
  return Array.isArray(list) ? list : [];
}

/**
 * Replaces the full downloads list in local storage.
 * @param {Array<object>} list
 */
export async function setDownloads(list) {
  if (!ext?.storage?.local) return;
  await callApi(ext.storage.local, 'set', { [DOWNLOADS_KEY]: list });
}

let storageOpQueue = Promise.resolve();

/**
 * Serializes read-modify-write operations on chrome.storage.local
 * to prevent concurrent downloads from overwriting each other's state.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function enqueueStorageOp(fn) {
  const run = storageOpQueue.then(fn, fn);
  storageOpQueue = run.catch(() => {});
  return run;
}

/**
 * Inserts or updates a single download item by id.
 * @param {object} item
 * @returns {Promise<Array<object>>}
 */
export function saveDownload(item) {
  return enqueueStorageOp(async () => {
    const list = await getDownloads();
    const idx = list.findIndex((d) => d.id === item.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...item, updatedAt: Date.now() };
    } else {
      list.unshift({ ...item, createdAt: item.createdAt || Date.now(), updatedAt: Date.now() });
    }
    await setDownloads(list.slice(0, 200));
    return list;
  });
}

/**
 * Removes a download item by id.
 * @param {string} id
 */
export function removeDownload(id) {
  return enqueueStorageOp(async () => {
    const list = await getDownloads();
    const filtered = list.filter((d) => d.id !== id);
    await setDownloads(filtered);
    return filtered;
  });
}

/**
 * Clears all completed, cancelled, or errored download entries.
 */
export function clearCompletedDownloads() {
  return enqueueStorageOp(async () => {
    const list = await getDownloads();
    const remaining = list.filter((d) => d.status === 'downloading' || d.status === 'paused' || d.status === 'queued');
    await setDownloads(remaining);
    return remaining;
  });
}

// ===== IndexedDB & OPFS Chunk Persistence =====

const IDB_NAME = 'dloader_chunks_db';
const IDB_VERSION = 1;
const IDB_STORE = 'chunks';

function openChunkDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const store = db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        store.createIndex('downloadId', 'downloadId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open ChunkStore IDB'));
  });
}

/**
 * Checks whether Origin Private File System (OPFS) is supported in the current context.
 * @returns {Promise<FileSystemDirectoryHandle|null>}
 */
export async function getOpfsRoot() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      return await navigator.storage.getDirectory();
    }
  } catch {
    // Ignore when OPFS is unavailable
  }
  return null;
}

export const ChunkStore = {
  /**
   * Stores a downloaded chunk ArrayBuffer for a given downloadId & chunkIndex.
   * @param {string} downloadId
   * @param {number} chunkIndex
   * @param {ArrayBuffer|Uint8Array} buffer
   */
  async saveChunk(downloadId, chunkIndex, buffer) {
    const ab = buffer instanceof Uint8Array
      ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
      : buffer;
    const db = await openChunkDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put({
        key: `${downloadId}:${chunkIndex}`,
        downloadId,
        chunkIndex,
        data: ab,
        byteLength: ab.byteLength,
        savedAt: Date.now()
      });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Chunk save failed'));
      };
    });
  },

  /**
   * Retrieves all saved chunks for a downloadId sorted by chunkIndex.
   * @param {string} downloadId
   * @returns {Promise<Array<{chunkIndex: number, data: ArrayBuffer, byteLength: number}>>}
   */
  async getChunks(downloadId) {
    const db = await openChunkDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const index = tx.objectStore(IDB_STORE).index('downloadId');
      const req = index.getAll(downloadId);
      req.onsuccess = () => {
        db.close();
        const rows = (req.result || []).sort((a, b) => a.chunkIndex - b.chunkIndex);
        resolve(rows);
      };
      req.onerror = () => {
        db.close();
        reject(req.error || new Error('Chunk read failed'));
      };
    });
  },

  /**
   * Deletes all stored chunks for a downloadId.
   * @param {string} downloadId
   */
  async deleteChunks(downloadId) {
    const db = await openChunkDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const index = store.index('downloadId');
      const req = index.getAllKeys(downloadId);
      req.onsuccess = () => {
        for (const key of req.result || []) {
          store.delete(key);
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Chunk delete failed'));
      };
    });
  }
};
