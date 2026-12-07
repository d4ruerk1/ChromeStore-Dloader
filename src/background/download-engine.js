// SPDX-License-Identifier: GPL-3.0
/**
 * Multi-connection HTTP/HTTPS Download Engine.
 * Supports HTTP Range dynamic chunking, parallel ReadableStream readers,
 * exponential backoff retry, IndexedDB chunk persistence, pause/resume,
 * and final blob assembly via offscreen document (Chrome) or direct Blob URL (Firefox).
 */
import { ChunkStore, saveDownload, getDownloads, getSettings } from '../utils/storage.js';

const MIN_CHUNKED_SIZE = 256 * 1024; // 256 KB
const MAX_RETRIES = 4;

/**
 * Extracts a clean filename from Content-Disposition or URL pathname.
 * @param {string} url
 * @param {string|null} [contentDisposition]
 * @param {string|null} [fallbackName]
 * @returns {string}
 */
export function resolveFilename(url, contentDisposition = null, fallbackName = null) {
  if (fallbackName && fallbackName.trim()) {
    return sanitizeFilename(fallbackName.trim());
  }
  if (contentDisposition) {
    const utf8Match = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (utf8Match?.[1]) {
      try {
        return sanitizeFilename(decodeURIComponent(utf8Match[1].replace(/["']/g, '')));
      } catch {
        // Fallback below
      }
    }
    const plainMatch = contentDisposition.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
    if (plainMatch?.[1]) {
      return sanitizeFilename(plainMatch[1].trim());
    }
  }
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    if (seg) {
      return sanitizeFilename(decodeURIComponent(seg));
    }
  } catch {
    // Ignore
  }
  return `download_${Date.now()}`;
}

function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 200) || `download_${Date.now()}`;
}

export class DownloadEngine {
  /**
   * @param {object} callbacks
   * @param {(item: object) => void} callbacks.onUpdate
   * @param {(item: object, chunksMime: string) => Promise<void>} callbacks.onFinalize
   */
  constructor({ onUpdate, onFinalize }) {
    this.onUpdate = onUpdate;
    this.onFinalize = onFinalize;
    /** @type {Map<string, { abortController: AbortController, item: object }>} */
    this.activeJobs = new Map();
    this._persistTimers = new Map();
  }

  /**
   * Probes server headers (`Accept-Ranges`, `Content-Length`, `Content-Type`).
   * @param {string} url
   * @param {AbortSignal} signal
   */
  async probeUrl(url, signal) {
    let headers = null;
    let status = 0;
    try {
      const headRes = await fetch(url, { method: 'HEAD', signal });
      status = headRes.status;
      if (headRes.ok) {
        headers = headRes.headers;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }

    let contentLength = Number(headers?.get('content-length') || 0);
    let acceptRanges = (headers?.get('accept-ranges') || '').toLowerCase() === 'bytes';
    let contentType = headers?.get('content-type') || 'application/octet-stream';
    let contentDisposition = headers?.get('content-disposition') || null;

    // Fallback Range probe when HEAD is blocked or omits range/size headers
    if (!headers || (!acceptRanges && !contentLength)) {
      try {
        const rangeRes = await fetch(url, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          signal
        });
        status = rangeRes.status;
        if (rangeRes.status === 206) {
          acceptRanges = true;
          const cr = rangeRes.headers.get('content-range') || '';
          const totalMatch = cr.match(/\/(\d+)$/);
          if (totalMatch) {
            contentLength = Number(totalMatch[1]);
          }
        } else if (!contentLength) {
          contentLength = Number(rangeRes.headers.get('content-length') || 0);
        }
        contentType = rangeRes.headers.get('content-type') || contentType;
        contentDisposition = rangeRes.headers.get('content-disposition') || contentDisposition;
        // Close the probe body promptly
        await rangeRes.body?.cancel?.();
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }

    return {
      status,
      contentLength: Number.isFinite(contentLength) ? contentLength : 0,
      acceptRanges,
      contentType,
      contentDisposition
    };
  }

  /**
   * Starts a new multi-connection HTTP/HTTPS download.
   * @param {object} params
   * @param {string} params.url
   * @param {string} [params.filename]
   * @param {string} [params.referrer]
   * @returns {Promise<object>}
   */
  async startDownload({ url, filename = null, referrer = null }) {
    const settings = await getSettings();
    const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const item = {
      id,
      type: 'http',
      url,
      referrer,
      filename: resolveFilename(url, null, filename),
      mimeType: 'application/octet-stream',
      status: 'downloading',
      totalBytes: 0,
      downloadedBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      connections: 1,
      chunks: [],
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await saveDownload(item);
    this.onUpdate(item);
    this._runJob(item, settings.maxConnections);
    return item;
  }

  /**
   * Pauses an active download, preserving completed/partial chunk progress.
   * @param {string} id
   */
  async pauseDownload(id) {
    const job = this.activeJobs.get(id);
    if (job) {
      job.item.status = 'paused';
      job.item.speedBps = 0;
      job.item.etaSeconds = null;
      job.abortController.abort('paused');
      this.activeJobs.delete(id);
      await saveDownload(job.item);
      this.onUpdate(job.item);
      return job.item;
    }

    const list = await getDownloads();
    const found = list.find((d) => d.id === id);
    if (found && found.status === 'downloading') {
      found.status = 'paused';
      found.speedBps = 0;
      await saveDownload(found);
      this.onUpdate(found);
    }
    return found || null;
  }

  /**
   * Resumes a paused or interrupted download from its saved chunk offsets.
   * @param {string} id
   */
  async resumeDownload(id) {
    if (this.activeJobs.has(id)) return this.activeJobs.get(id).item;
    const list = await getDownloads();
    const item = list.find((d) => d.id === id);
    if (!item || item.type !== 'http') return null;

    const settings = await getSettings();
    item.status = 'downloading';
    item.error = null;
    await saveDownload(item);
    this.onUpdate(item);
    this._runJob(item, item.connections || settings.maxConnections);
    return item;
  }

  /**
   * Cancels a download and cleans up stored chunks.
   * @param {string} id
   */
  async cancelDownload(id) {
    const job = this.activeJobs.get(id);
    if (job) {
      job.item.status = 'cancelled';
      job.item.speedBps = 0;
      job.abortController.abort('cancelled');
      this.activeJobs.delete(id);
      await saveDownload(job.item);
      this.onUpdate(job.item);
    } else {
      const list = await getDownloads();
      const found = list.find((d) => d.id === id);
      if (found) {
        found.status = 'cancelled';
        found.speedBps = 0;
        await saveDownload(found);
        this.onUpdate(found);
      }
    }
    await ChunkStore.deleteChunks(id).catch(() => {});
  }

  async _runJob(item, maxConnections) {
    const abortController = new AbortController();
    this.activeJobs.set(item.id, { abortController, item });
    const signal = abortController.signal;

    try {
      // Probe if chunks haven't been planned yet
      if (!Array.isArray(item.chunks) || item.chunks.length === 0) {
        const probe = await this.probeUrl(item.url, signal);
        item.totalBytes = probe.contentLength;
        item.mimeType = probe.contentType || item.mimeType;
        if (probe.contentDisposition) {
          item.filename = resolveFilename(item.url, probe.contentDisposition, null);
        }

        const canSplit = probe.acceptRanges && probe.contentLength >= MIN_CHUNKED_SIZE;
        const n = canSplit ? Math.min(16, Math.max(1, maxConnections)) : 1;
        item.connections = n;

        if (canSplit) {
          const chunkSize = Math.ceil(probe.contentLength / n);
          item.chunks = Array.from({ length: n }, (_, index) => {
            const start = index * chunkSize;
            const end = Math.min(probe.contentLength - 1, start + chunkSize - 1);
            return {
              index,
              start,
              end,
              downloaded: 0,
              done: false
            };
          });
        } else {
          item.chunks = [
            {
              index: 0,
              start: 0,
              end: probe.contentLength > 0 ? probe.contentLength - 1 : -1,
              downloaded: 0,
              done: false
            }
          ];
        }
        await saveDownload(item);
        this.onUpdate(item);
      }

      // Speed meter loop
      let lastBytes = item.downloadedBytes || 0;
      let lastTick = Date.now();
      const speedTimer = setInterval(() => {
        if (signal.aborted) return;
        const now = Date.now();
        const dt = Math.max(0.2, (now - lastTick) / 1000);
        const currentBytes = item.chunks.reduce((acc, c) => acc + (c.downloaded || 0), 0);
        item.downloadedBytes = currentBytes;
        const delta = Math.max(0, currentBytes - lastBytes);
        item.speedBps = Math.round(delta / dt);
        if (item.totalBytes > 0 && item.speedBps > 0) {
          item.etaSeconds = Math.ceil((item.totalBytes - currentBytes) / item.speedBps);
        } else {
          item.etaSeconds = null;
        }
        lastBytes = currentBytes;
        lastTick = now;
        this.onUpdate(item);
        this._schedulePersist(item);
      }, 500);

      try {
        const pendingChunks = item.chunks.filter((c) => !c.done);
        await Promise.all(pendingChunks.map((chunk) => this._downloadChunk(item, chunk, signal)));
      } finally {
        clearInterval(speedTimer);
      }

      if (signal.aborted) return;

      item.downloadedBytes = item.chunks.reduce((acc, c) => acc + c.downloaded, 0);
      if (!item.totalBytes) item.totalBytes = item.downloadedBytes;
      item.speedBps = 0;
      item.etaSeconds = 0;
      item.status = 'assembling';
      await saveDownload(item);
      this.onUpdate(item);

      await this.onFinalize(item, item.mimeType);

      item.status = 'completed';
      item.completedAt = Date.now();
      await saveDownload(item);
      this.onUpdate(item);
      this.activeJobs.delete(item.id);
    } catch (err) {
      this.activeJobs.delete(item.id);
      if (signal.aborted) {
        // Already updated by pauseDownload or cancelDownload
        return;
      }
      item.status = 'error';
      item.speedBps = 0;
      item.etaSeconds = null;
      item.error = err?.message || String(err);
      await saveDownload(item);
      this.onUpdate(item);
    }
  }

  async _downloadChunk(item, chunk, signal) {
    let attempt = 0;
    const isSingleStream = item.connections === 1 && chunk.end < 0;

    // Load previously persisted partial bytes for this chunk on resume
    let existingPart = new Uint8Array(0);
    if (!isSingleStream && chunk.downloaded > 0) {
      const savedRows = await ChunkStore.getChunks(item.id).catch(() => []);
      const row = savedRows.find((r) => r.chunkIndex === chunk.index);
      if (row && row.data) {
        existingPart = new Uint8Array(row.data);
        chunk.downloaded = existingPart.byteLength;
      } else {
        chunk.downloaded = 0;
      }
    } else {
      chunk.downloaded = 0;
    }

    while (true) {
      if (signal.aborted) return;
      try {
        const headers = {};
        if (!isSingleStream && chunk.end >= chunk.start) {
          const rangeStart = chunk.start + chunk.downloaded;
          if (rangeStart > chunk.end) {
            chunk.done = true;
            return;
          }
          headers.Range = `bytes=${rangeStart}-${chunk.end}`;
        }

        const res = await fetch(item.url, { headers, signal });
        if (!res.ok && res.status !== 206) {
          throw new Error(`HTTP ${res.status} on chunk ${chunk.index}`);
        }

        // If server ignored Range on resume, reset this chunk
        if (!isSingleStream && chunk.downloaded > 0 && res.status === 200) {
          existingPart = new Uint8Array(0);
          chunk.downloaded = 0;
        }

        const reader = res.body.getReader();
        const parts = existingPart.byteLength > 0 ? [existingPart] : [];
        let bytesSinceFlush = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parts.push(value);
            chunk.downloaded += value.byteLength;
            bytesSinceFlush += value.byteLength;

            // Periodically checkpoint chunk buffer for resume resilience
            if (bytesSinceFlush >= 512 * 1024) {
              const merged = concatUint8Arrays(parts);
              parts.length = 0;
              parts.push(merged);
              await ChunkStore.saveChunk(item.id, chunk.index, merged);
              bytesSinceFlush = 0;
            }
          }
        }

        const finalBuffer = concatUint8Arrays(parts);
        await ChunkStore.saveChunk(item.id, chunk.index, finalBuffer);
        chunk.downloaded = finalBuffer.byteLength;
        chunk.done = true;
        return;
      } catch (err) {
        if (signal.aborted) {
          // Persist partial bytes before pausing
          return;
        }
        attempt += 1;
        if (attempt > MAX_RETRIES) {
          throw err;
        }
        const delayMs = 500 * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  _schedulePersist(item) {
    if (this._persistTimers.has(item.id)) return;
    const t = setTimeout(() => {
      this._persistTimers.delete(item.id);
      saveDownload(item).catch(() => {});
    }, 2000);
    this._persistTimers.set(item.id, t);
  }
}

function concatUint8Arrays(arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}
