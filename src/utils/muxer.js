// SPDX-License-Identifier: GPL-3.0
/**
 * HLS (.m3u8) and DASH (.mpd) manifest parser and non-DRM segment muxer.
 * Uses optional local ffmpeg.wasm when present, or cleanly packages fMP4/MPEG-TS segments.
 * Strictly refuses any DRM-protected or encrypted manifests.
 */
import { detectDrmInManifest } from './compliance-filter.js';

/**
 * Resolves a relative segment/playlist URI against a base URL.
 * @param {string} baseUrl
 * @param {string} relative
 * @returns {string}
 */
export function resolveUrl(baseUrl, relative) {
  try {
    return new URL(relative, baseUrl).href;
  } catch {
    return relative;
  }
}

/**
 * Parses an HLS (.m3u8) master or media playlist.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{
 *   type: 'master'|'media',
 *   drm: { hasDrm: boolean, system?: string },
 *   variants?: Array<{ url: string, bandwidth: number, resolution?: string }>,
 *   initSegment?: string|null,
 *   segments?: Array<string>
 * }}
 */
export function parseHlsManifest(text, baseUrl) {
  const drm = detectDrmInManifest(text, 'hls');
  if (drm.hasDrm) {
    return { type: 'media', drm, segments: [], initSegment: null };
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // Master playlist detection
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const resMatch = line.match(/RESOLUTION=([0-9xX]+)/i);
        const nextLine = lines[i + 1];
        if (nextLine && !nextLine.startsWith('#')) {
          variants.push({
            url: resolveUrl(baseUrl, nextLine),
            bandwidth: bwMatch ? Number(bwMatch[1]) : 0,
            resolution: resMatch ? resMatch[1] : undefined
          });
        }
      }
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { type: 'master', drm, variants };
  }

  // Media playlist
  let initSegment = null;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/);
      if (uriMatch) {
        initSegment = resolveUrl(baseUrl, uriMatch[1]);
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push(resolveUrl(baseUrl, line));
  }

  return { type: 'media', drm, initSegment, segments };
}

/**
 * Parses a DASH (.mpd) manifest (non-DRM only).
 * Supports SegmentList and SegmentTemplate (number-based) representations.
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{
 *   drm: { hasDrm: boolean, system?: string },
 *   initSegment: string|null,
 *   segments: Array<string>,
 *   mimeType: string
 * }}
 */
export function parseDashManifest(text, baseUrl) {
  const drm = detectDrmInManifest(text, 'dash');
  if (drm.hasDrm) {
    return { drm, initSegment: null, segments: [], mimeType: 'video/mp4' };
  }

  let effectiveBase = baseUrl;
  const baseMatch = text.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
  if (baseMatch && baseMatch[1]) {
    effectiveBase = resolveUrl(baseUrl, baseMatch[1].trim());
  }

  const segments = [];
  let initSegment = null;

  // Extract SegmentURL entries if present
  const segUrlRegex = /<SegmentURL[^>]+media="([^"]+)"/gi;
  let m;
  while ((m = segUrlRegex.exec(text)) !== null) {
    segments.push(resolveUrl(effectiveBase, m[1]));
  }

  // Extract Initialization sourceURL if present
  const initMatch = text.match(/<Initialization[^>]+sourceURL="([^"]+)"/i);
  if (initMatch && initMatch[1]) {
    initSegment = resolveUrl(effectiveBase, initMatch[1]);
  }

  // If no SegmentURL list, try SegmentTemplate with SegmentTimeline or duration
  if (segments.length === 0) {
    const tplMatch = text.match(/<SegmentTemplate\b([^>]*)>/i);
    if (tplMatch) {
      const attrs = tplMatch[1];
      const mediaTpl = attrs.match(/media="([^"]+)"/i)?.[1];
      const initTpl = attrs.match(/initialization="([^"]+)"/i)?.[1];
      const startNum = Number(attrs.match(/startNumber="(\d+)"/i)?.[1] || 1);
      const repId = text.match(/<Representation\b[^>]*id="([^"]+)"/i)?.[1] || '0';

      if (initTpl) {
        initSegment = resolveUrl(effectiveBase, initTpl.replace('$RepresentationID$', repId));
      }

      // Count timeline segments (<S ... r="repeat">)
      let count = 0;
      const sRegex = /<S\b([^>]*)\/?>/gi;
      let sm;
      while ((sm = sRegex.exec(text)) !== null) {
        const r = Number(sm[1].match(/\br="(\d+)"/i)?.[1] || 0);
        count += 1 + r;
      }

      if (mediaTpl && count > 0) {
        for (let i = 0; i < count; i++) {
          const segPath = mediaTpl
            .replace('$RepresentationID$', repId)
            .replace('$Number$', String(startNum + i));
          segments.push(resolveUrl(effectiveBase, segPath));
        }
      }
    }
  }

  // Fallback: single progressive BaseURL media file
  if (segments.length === 0 && baseMatch && baseMatch[1] && /\.(mp4|webm|m4v)(\?|$)/i.test(baseMatch[1])) {
    segments.push(effectiveBase);
  }

  return {
    drm,
    initSegment,
    segments,
    mimeType: 'video/mp4'
  };
}

async function fetchWithRetry(url, signal, retries = 3) {
  let attempt = 0;
  while (true) {
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.arrayBuffer();
    } catch (err) {
      if (signal?.aborted || attempt >= retries) throw err;
      attempt += 1;
      await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt - 1)));
    }
  }
}

/**
 * Downloads stream segments in parallel and muxes them into a single Blob.
 * Uses `globalThis.FFmpegWASM` if bundled/available; otherwise safely packs fMP4 or MPEG-TS.
 * @param {object} opts
 * @param {Array<string>} opts.segments
 * @param {string|null} [opts.initSegment]
 * @param {'mp4'|'ts'} [opts.format='mp4']
 * @param {number} [opts.concurrency=4]
 * @param {(done: number, total: number, bytes: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ blob: Blob, ext: string, mimeType: string }>}
 */
export async function downloadAndMuxSegments({
  segments,
  initSegment = null,
  format = 'mp4',
  concurrency = 4,
  onProgress,
  signal
}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('No media segments found to download');
  }

  const total = segments.length + (initSegment ? 1 : 0);
  let completed = 0;
  let totalBytes = 0;

  let initBuf = null;
  if (initSegment) {
    initBuf = await fetchWithRetry(initSegment, signal);
    completed += 1;
    totalBytes += initBuf.byteLength;
    onProgress?.(completed, total, totalBytes);
  }

  const buffers = new Array(segments.length);
  let cursor = 0;

  async function worker() {
    while (cursor < segments.length) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = cursor++;
      const buf = await fetchWithRetry(segments[idx], signal);
      buffers[idx] = buf;
      completed += 1;
      totalBytes += buf.byteLength;
      onProgress?.(completed, total, totalBytes);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, segments.length) }, () => worker());
  await Promise.all(workers);

  const orderedParts = initBuf ? [initBuf, ...buffers] : buffers;

  // Optional ffmpeg.wasm muxing when provided in the extension bundle
  if (typeof globalThis.FFmpegWASM?.FFmpeg === 'function') {
    try {
      const ffmpeg = new globalThis.FFmpegWASM.FFmpeg();
      await ffmpeg.load();
      const inputExt = initBuf || format === 'mp4' ? 'm4s' : 'ts';
      const concat = new Blob(orderedParts);
      await ffmpeg.writeFile(`input.${inputExt}`, new Uint8Array(await concat.arrayBuffer()));
      await ffmpeg.exec(['-i', `input.${inputExt}`, '-c', 'copy', '-movflags', '+faststart', 'output.mp4']);
      const outData = await ffmpeg.readFile('output.mp4');
      return {
        blob: new Blob([outData.buffer], { type: 'video/mp4' }),
        ext: 'mp4',
        mimeType: 'video/mp4'
      };
    } catch {
      // Fallback to direct container packing below
    }
  }

  const isTs = !initBuf && /\.ts(\?|$)/i.test(segments[0] || '');
  const mimeType = isTs ? 'video/mp2t' : 'video/mp4';
  const ext = isTs ? 'ts' : 'mp4';

  return {
    blob: new Blob(orderedParts, { type: mimeType }),
    ext,
    mimeType
  };
}
