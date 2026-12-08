// SPDX-License-Identifier: GPL-3.0
/**
 * Dloader Background Service Worker (Chrome MV3) / Event Page (Firefox MV3).
 * Orchestrates download interception, multi-connection HTTP engine, BitTorrent/Magnet,
 * opt-in Media Sniffer, action badge updates, and UI messaging.
 */
import { ext, callApi, isFirefox } from '../utils/compat.js';
import {
  ChunkStore,
  clearCompletedDownloads,
  getDownloads,
  getSettings,
  removeDownload,
  saveDownload,
  saveSettings
} from '../utils/storage.js';
import { isUrlAllowedForMedia } from '../utils/compliance-filter.js';
import { TARGET_STORE } from '../utils/build-config.js';
import { downloadAndMuxSegments, parseDashManifest, parseHlsManifest } from '../utils/muxer.js';
import { DownloadEngine, resolveFilename } from './download-engine.js';
import { TorrentManager } from './torrent-manager.js';
import { MediaSniffer } from './media-sniffer.js';

const internalSaveUrls = new Set();
const internalSaveIds = new Set();
const internalSaveFilenames = new Map();
const seenBrowserDownloadIds = new Set();
const mediaAbortControllers = new Map();

const mediaSniffer = new MediaSniffer();

async function ensureOffscreenDocument() {
  if (isFirefox() || !ext?.offscreen) return;
  try {
    if (ext.offscreen.hasDocument) {
      const exists = await ext.offscreen.hasDocument();
      if (exists) return;
    }
    await ext.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['BLOBS', 'WEB_RTC'],
      justification: 'Assemble multi-connection download blobs and sustain WebRTC/WebSocket torrent connections.'
    });
  } catch (err) {
    if (!String(err?.message || '').includes('Only a single offscreen')) {
      console.warn('Offscreen setup warning:', err);
    }
  }
}

async function sendToOffscreen(msg) {
  await ensureOffscreenDocument();
  return callApi(ext.runtime, 'sendMessage', msg);
}

/**
 * Saves chunks from ChunkStore (or an explicit Blob on Firefox) to the user's Downloads folder.
 * Marks the blob URL so our own download interceptor ignores it.
 */
async function finalizeDownloadToDisk(item, mimeType) {
  let objectUrl = null;

  if (isFirefox() || !ext?.offscreen) {
    const rows = await ChunkStore.getChunks(item.id);
    const blob = new Blob(rows.map((r) => r.data), { type: mimeType || 'application/octet-stream' });
    objectUrl = URL.createObjectURL(blob);
  } else {
    const res = await sendToOffscreen({
      target: 'offscreen',
      type: 'ASSEMBLE_BLOB_URL',
      downloadId: item.id,
      mimeType: mimeType || 'application/octet-stream'
    });
    if (!res?.ok || !res.objectUrl) {
      throw new Error(res?.error || 'Failed to assemble blob URL in offscreen document');
    }
    objectUrl = res.objectUrl;
  }

  internalSaveUrls.add(objectUrl);
  internalSaveFilenames.set(objectUrl, item.filename);
  try {
    const dlId = await callApi(ext.downloads, 'download', {
      url: objectUrl,
      filename: item.filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    if (typeof dlId === 'number') {
      internalSaveIds.add(dlId);
      internalSaveFilenames.set(dlId, item.filename);
    }

    // Revoke temporary Blob URL & clean ChunkStore after browser starts/finishes saving
    setTimeout(async () => {
      internalSaveUrls.delete(objectUrl);
      internalSaveFilenames.delete(objectUrl);
      if (typeof dlId === 'number') {
        internalSaveFilenames.delete(dlId);
      }
      if (isFirefox() || !ext?.offscreen) {
        URL.revokeObjectURL(objectUrl);
      } else {
        await sendToOffscreen({ target: 'offscreen', type: 'REVOKE_BLOB_URL', objectUrl }).catch(() => {});
      }
      await ChunkStore.deleteChunks(item.id).catch(() => {});
    }, 15000);
  } catch (err) {
    internalSaveUrls.delete(objectUrl);
    internalSaveFilenames.delete(objectUrl);
    throw err;
  }
}

function broadcastStateUpdate(item) {
  updateBadge().catch(() => {});
  ext?.runtime?.sendMessage?.({ type: 'DOWNLOAD_UPDATED', item })?.catch?.(() => {});
}

const downloadEngine = new DownloadEngine({
  onUpdate: broadcastStateUpdate,
  onFinalize: finalizeDownloadToDisk
});

const torrentManager = new TorrentManager({
  onUpdate: broadcastStateUpdate,
  onFinalize: finalizeDownloadToDisk,
  sendToOffscreen
});

async function updateBadge() {
  if (!ext?.action) return;
  const list = await getDownloads();
  const active = list.filter((d) => d.status === 'downloading' || d.status === 'assembling');
  if (active.length === 0) {
    await callApi(ext.action, 'setBadgeText', { text: '' }).catch(() => {});
    return;
  }
  await callApi(ext.action, 'setBadgeBackgroundColor', { color: '#9e8cfc' }).catch(() => {});
  if (active.length === 1 && active[0].totalBytes > 0) {
    const pct = Math.min(99, Math.round((active[0].downloadedBytes / active[0].totalBytes) * 100));
    await callApi(ext.action, 'setBadgeText', { text: `${pct}%` }).catch(() => {});
  } else {
    await callApi(ext.action, 'setBadgeText', { text: String(active.length) }).catch(() => {});
  }
}

async function applyShelfPreference(disableShelf) {
  try {
    if (ext?.downloads?.setUiOptions) {
      await ext.downloads.setUiOptions({ enabled: !disableShelf });
    } else if (ext?.downloads?.setShelfEnabled) {
      ext.downloads.setShelfEnabled(!disableShelf);
    }
  } catch {
    // Not supported on all browser versions
  }
}

async function interceptNativeDownload(downloadItem) {
  if (!downloadItem || seenBrowserDownloadIds.has(downloadItem.id)) return;
  const url = downloadItem.finalUrl || downloadItem.url || '';

  if (
    internalSaveIds.has(downloadItem.id) ||
    internalSaveUrls.has(url) ||
    url.startsWith('blob:') ||
    url.startsWith('data:') ||
    url.startsWith('chrome-extension:') ||
    url.startsWith('moz-extension:')
  ) {
    return;
  }

  const settings = await getSettings();
  if (!settings.isInterceptionEnabled || !settings.tosAccepted) return;

  seenBrowserDownloadIds.add(downloadItem.id);

  // Immediately cancel & erase native browser download so Dloader takes over cleanly
  try {
    await callApi(ext.downloads, 'cancel', downloadItem.id).catch(() => {});
    await callApi(ext.downloads, 'erase', { id: downloadItem.id }).catch(() => {});
  } finally {
    setTimeout(() => seenBrowserDownloadIds.delete(downloadItem.id), 10000);
  }

  const isTorrent =
    downloadItem.mime === 'application/x-bittorrent' ||
    /\.torrent(\?|$)/i.test(url) ||
    /\.torrent$/i.test(downloadItem.filename || '');

  if (isTorrent) {
    const res = await fetch(url);
    if (res.ok) {
      const buf = await res.arrayBuffer();
      await torrentManager.addTorrentBuffer(buf);
      return;
    }
  }

  if (/^https?:\/\//i.test(url)) {
    const suggestedName = downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : null;
    await downloadEngine.startDownload({
      url,
      filename: suggestedName,
      referrer: downloadItem.referrer || null
    });
  }
}

async function handleMediaDownload({ url, kind, filename, tabUrl }) {
  const settings = await getSettings();
  if (!settings.isMediaSnifferEnabled) {
    throw new Error('Media Sniffer is disabled');
  }

  const check = isUrlAllowedForMedia(url);
  if (!check.allowed) {
    throw new Error(`Blocked by store policy: ${check.reason}`);
  }

  if (kind === 'mp4' || kind === 'webm') {
    return downloadEngine.startDownload({
      url,
      filename: filename || resolveFilename(url, null, `video.${kind}`)
    });
  }

  // HLS (.m3u8) or DASH (.mpd) non-DRM manifest download + mux
  const manifestRes = await fetch(url);
  if (!manifestRes.ok) throw new Error(`Manifest HTTP ${manifestRes.status}`);
  const manifestText = await manifestRes.text();

  let segments = [];
  let initSegment = null;

  if (kind === 'hls') {
    let parsed = parseHlsManifest(manifestText, url);
    if (parsed.drm.hasDrm) {
      throw new Error(`DRM-protected stream (${parsed.drm.system}) cannot be downloaded.`);
    }
    if (parsed.type === 'master' && parsed.variants?.length) {
      const bestUrl = parsed.variants[0].url;
      const subRes = await fetch(bestUrl);
      if (!subRes.ok) throw new Error(`Variant playlist HTTP ${subRes.status}`);
      parsed = parseHlsManifest(await subRes.text(), bestUrl);
      if (parsed.drm.hasDrm) {
        throw new Error(`DRM-protected stream (${parsed.drm.system}) cannot be downloaded.`);
      }
    }
    segments = parsed.segments || [];
    initSegment = parsed.initSegment || null;
  } else if (kind === 'dash') {
    const parsed = parseDashManifest(manifestText, url);
    if (parsed.drm.hasDrm) {
      throw new Error(`DRM-protected stream (${parsed.drm.system}) cannot be downloaded.`);
    }
    segments = parsed.segments;
    initSegment = parsed.initSegment;
  }

  const id = `med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const item = {
    id,
    type: 'media',
    url,
    referrer: tabUrl || null,
    filename: resolveFilename(url, null, filename || 'media_stream.mp4').replace(/\.(m3u8|mpd)$/i, '.mp4'),
    status: 'downloading',
    totalBytes: segments.length,
    downloadedBytes: 0,
    speedBps: 0,
    connections: 4,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  const controller = new AbortController();
  mediaAbortControllers.set(item.id, controller);

  await saveDownload(item);
  broadcastStateUpdate(item);

  (async () => {
    try {
      const { blob, ext: outExt, mimeType } = await downloadAndMuxSegments({
        segments,
        initSegment,
        concurrency: 4,
        signal: controller.signal,
        onProgress: (done, total, bytes) => {
          item.downloadedBytes = bytes;
          item.totalBytes = Math.max(bytes, Math.round((bytes / Math.max(1, done)) * total));
          broadcastStateUpdate(item);
        }
      });

      if (controller.signal.aborted) return;

      const base = item.filename.replace(/\.[^.]+$/, '');
      item.filename = `${base}.${outExt}`;
      item.status = 'assembling';
      broadcastStateUpdate(item);

      const ab = await blob.arrayBuffer();
      if (controller.signal.aborted) return;

      await ChunkStore.saveChunk(item.id, 0, ab);
      await finalizeDownloadToDisk(item, mimeType);

      item.status = 'completed';
      item.downloadedBytes = ab.byteLength;
      item.totalBytes = ab.byteLength;
      item.completedAt = Date.now();
      await saveDownload(item);
      broadcastStateUpdate(item);
    } catch (err) {
      if (controller.signal.aborted) {
        item.status = 'cancelled';
        item.speedBps = 0;
        await saveDownload(item);
        broadcastStateUpdate(item);
        return;
      }
      item.status = 'error';
      item.error = err?.message || String(err);
      await saveDownload(item);
      broadcastStateUpdate(item);
    } finally {
      mediaAbortControllers.delete(item.id);
    }
  })();

  return item;
}

// ===== Initialization & Lifecycle =====

async function bootstrap() {
  const settings = await getSettings();
  mediaSniffer.init(settings.isMediaSnifferEnabled === true);
  await applyShelfPreference(settings.disableNativeShelf);

  // Mark any previously interrupted active downloads as paused cleanly
  const list = await getDownloads();
  let changed = false;
  for (const d of list) {
    if (d.status === 'downloading' || d.status === 'assembling') {
      d.status = 'paused';
      d.speedBps = 0;
      changed = true;
    }
  }
  if (changed) {
    await Promise.all(list.map((d) => saveDownload(d)));
  }
  await updateBadge();
}

bootstrap().catch((err) => console.error('Dloader bootstrap error:', err));

// Download interception hooks (Chromium uses onDeterminingFilename; Firefox uses onCreated)
if (ext?.downloads?.onDeterminingFilename) {
  ext.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const url = item.finalUrl || item.url || '';
    if (internalSaveUrls.has(url) || internalSaveIds.has(item.id)) {
      const expectedName = internalSaveFilenames.get(item.id) || internalSaveFilenames.get(url);
      try {
        if (expectedName) {
          suggest?.({ filename: expectedName, conflictAction: 'uniquify' });
        } else {
          suggest?.();
        }
      } catch {
        // Ignore
      }
      return;
    }

    interceptNativeDownload(item).catch((e) => console.warn('Intercept error:', e));
    try {
      suggest?.();
    } catch {
      // Ignore
    }
  });
}
if (ext?.downloads?.onCreated) {
  ext.downloads.onCreated.addListener((item) => {
    // On Chromium wait briefly for onDeterminingFilename unless URL is already final
    if (!ext.downloads.onDeterminingFilename) {
      interceptNativeDownload(item).catch((e) => console.warn('Intercept error:', e));
    }
  });
}

// ===== Runtime Messaging =====

ext?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case 'GET_STATE': {
        const [settings, downloads] = await Promise.all([getSettings(), getDownloads()]);
        return { ok: true, settings, downloads, targetStore: isFirefox() ? 'firefox' : TARGET_STORE };
      }

      case 'ACCEPT_TOS': {
        const settings = await saveSettings({ tosAccepted: true });
        return { ok: true, settings };
      }

      case 'DISMISS_ONBOARDING': {
        const settings = await saveSettings({ onboardingDismissed: true });
        return { ok: true, settings };
      }

      case 'UPDATE_SETTINGS': {
        const settings = await saveSettings(msg.patch || {});
        if ('isMediaSnifferEnabled' in (msg.patch || {})) {
          mediaSniffer.setEnabled(settings.isMediaSnifferEnabled);
        }
        if ('disableNativeShelf' in (msg.patch || {})) {
          await applyShelfPreference(settings.disableNativeShelf);
        }
        return { ok: true, settings };
      }

      case 'ADD_DOWNLOAD': {
        const url = String(msg.url || '').trim();
        if (!url) throw new Error('Empty URL');
        if (url.toLowerCase().startsWith('magnet:?')) {
          const item = await torrentManager.addMagnet(url);
          return { ok: true, item };
        }
        if (!/^https?:\/\//i.test(url)) {
          throw new Error('Only HTTP, HTTPS, and magnet: URLs are supported');
        }
        if (/\.torrent(\?|$)/i.test(url)) {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const item = await torrentManager.addTorrentBuffer(await res.arrayBuffer());
          return { ok: true, item };
        }
        const item = await downloadEngine.startDownload({ url, filename: msg.filename || null });
        return { ok: true, item };
      }

      case 'ADD_TORRENT_FILE': {
        const bytes = new Uint8Array(msg.bytes || []);
        const item = await torrentManager.addTorrentBuffer(bytes);
        return { ok: true, item };
      }

      case 'PAUSE_DOWNLOAD': {
        const list = await getDownloads();
        const found = list.find((d) => d.id === msg.id);
        if (found?.type === 'media') {
          const ctrl = mediaAbortControllers.get(msg.id);
          ctrl?.abort('cancelled');
          mediaAbortControllers.delete(msg.id);
          found.status = 'cancelled';
          found.speedBps = 0;
          await saveDownload(found);
          broadcastStateUpdate(found);
        } else if (found?.type === 'torrent') {
          await torrentManager.pauseTorrent(msg.id);
        } else {
          await downloadEngine.pauseDownload(msg.id);
        }
        return { ok: true };
      }

      case 'RESUME_DOWNLOAD': {
        await downloadEngine.resumeDownload(msg.id);
        return { ok: true };
      }

      case 'CANCEL_DOWNLOAD': {
        const list = await getDownloads();
        const found = list.find((d) => d.id === msg.id);
        if (found?.type === 'media') {
          const ctrl = mediaAbortControllers.get(msg.id);
          ctrl?.abort('cancelled');
          mediaAbortControllers.delete(msg.id);
          found.status = 'cancelled';
          found.speedBps = 0;
          await saveDownload(found);
          broadcastStateUpdate(found);
          await ChunkStore.deleteChunks(msg.id).catch(() => {});
        } else if (found?.type === 'torrent') {
          await torrentManager.cancelTorrent(msg.id);
        } else {
          await downloadEngine.cancelDownload(msg.id);
        }
        return { ok: true };
      }

      case 'REMOVE_DOWNLOAD': {
        await ChunkStore.deleteChunks(msg.id).catch(() => {});
        const downloads = await removeDownload(msg.id);
        await updateBadge();
        return { ok: true, downloads };
      }

      case 'CLEAR_COMPLETED': {
        const downloads = await clearCompletedDownloads();
        await updateBadge();
        return { ok: true, downloads };
      }

      case 'GET_TAB_MEDIA': {
        const tabId = msg.tabId;
        const tabUrl = msg.tabUrl || '';
        return { ok: true, ...mediaSniffer.getMediaForTab(tabId, tabUrl) };
      }

      case 'DOWNLOAD_MEDIA': {
        const item = await handleMediaDownload(msg);
        return { ok: true, item };
      }

      case 'OPEN_DASHBOARD': {
        const dashUrl = ext.runtime.getURL('ui/dashboard/dashboard.html');
        await callApi(ext.tabs, 'create', { url: dashUrl });
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));

  return true;
});
