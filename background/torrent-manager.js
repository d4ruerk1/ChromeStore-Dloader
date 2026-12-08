// SPDX-License-Identifier: GPL-3.0
/**
 * Pure-JS BitTorrent & Magnet Manager (zero external desktop dependencies).
 * - Parses magnet:? URIs and bencoded .torrent files (computing SHA-1 infoHash).
 * - Supports BEP 19 WebSeeds (HTTP/HTTPS) and WebSocket/WebRTC peer sessions
 *   via offscreen document (Chrome MV3) or Event Page (Firefox).
 * - Enforces configurable upload cap and automatic Download-only stop at 100%.
 */
import { ChunkStore, getDownloads, getSettings, saveDownload } from '../utils/storage.js';

const textDecoder = new TextDecoder('utf-8');

/**
 * Parses a magnet:? URI into infoHash, display name, trackers, and BEP 19 WebSeeds.
 * @param {string} uri
 * @returns {{
 *   infoHash: string,
 *   name: string,
 *   trackers: string[],
 *   wssTrackers: string[],
 *   webSeeds: string[]
 * }}
 */
export function parseMagnetUri(uri) {
  if (!uri || typeof uri !== 'string' || !uri.toLowerCase().startsWith('magnet:?')) {
    throw new Error('Invalid magnet URI');
  }
  const query = uri.slice(uri.indexOf('?') + 1);
  const params = new URLSearchParams(query);

  const xtList = params.getAll('xt');
  let infoHash = '';
  for (const xt of xtList) {
    const match = xt.match(/^urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})$/);
    if (match) {
      infoHash = match[1].length === 32 ? base32ToHex(match[1]) : match[1].toLowerCase();
      break;
    }
  }
  if (!infoHash) {
    throw new Error('Magnet URI missing valid BitTorrent infoHash (urn:btih)');
  }

  const name = params.get('dn') || `torrent_${infoHash.slice(0, 8)}`;
  const trackers = params.getAll('tr').filter(Boolean);
  const wssTrackers = trackers.filter((t) => /^wss?:\/\//i.test(t));
  const webSeeds = [...params.getAll('ws'), ...params.getAll('as')].filter((u) => /^https?:\/\//i.test(u));

  return { infoHash, name, trackers, wssTrackers, webSeeds };
}

function base32ToHex(b32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of b32.toUpperCase()) {
    const val = alphabet.indexOf(ch);
    if (val < 0) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.slice(0, 40).toLowerCase();
}

/**
 * Decodes a Bencode byte buffer into JS primitives/objects, returning the decoded value
 * and byte span of the `info` dictionary when present.
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{ value: any, infoSlice: Uint8Array|null }}
 */
export function decodeBencode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let pos = 0;
  let infoSlice = null;

  function readUntil(delimiterByte) {
    const start = pos;
    while (pos < bytes.length && bytes[pos] !== delimiterByte) pos++;
    if (pos >= bytes.length) throw new Error('Malformed bencode: unexpected EOF');
    return textDecoder.decode(bytes.subarray(start, pos));
  }

  function parseValue() {
    if (pos >= bytes.length) throw new Error('Malformed bencode: EOF');
    const ch = bytes[pos];

    // Integer: i<num>e
    if (ch === 0x69) {
      pos++;
      const numStr = readUntil(0x65);
      pos++;
      return Number(numStr);
    }

    // List: l...e
    if (ch === 0x6c) {
      pos++;
      const list = [];
      while (bytes[pos] !== 0x65) {
        list.push(parseValue());
      }
      pos++;
      return list;
    }

    // Dictionary: d...e
    if (ch === 0x64) {
      pos++;
      const dict = {};
      while (bytes[pos] !== 0x65) {
        const keyBytes = parseByteString();
        const key = textDecoder.decode(keyBytes);
        const valStart = pos;
        const val = parseValue();
        const valEnd = pos;
        if (key === 'info' && !infoSlice) {
          infoSlice = bytes.subarray(valStart, valEnd);
        }
        dict[key] = val;
      }
      pos++;
      return dict;
    }

    // Byte string: <len>:<bytes>
    if (ch >= 0x30 && ch <= 0x39) {
      return parseByteString();
    }

    throw new Error(`Malformed bencode token at offset ${pos}`);
  }

  function parseByteString() {
    const lenStr = readUntil(0x3a); // ':'
    const len = Number(lenStr);
    if (!Number.isInteger(len) || len < 0) throw new Error('Invalid bencode string length');
    pos++; // skip ':'
    const slice = bytes.subarray(pos, pos + len);
    pos += len;
    return slice;
  }

  const value = parseValue();
  return { value, infoSlice };
}

/**
 * Parses a .torrent ArrayBuffer into structured metadata + SHA-1 infoHash.
 * @param {ArrayBuffer|Uint8Array} buffer
 */
export async function parseTorrentFile(buffer) {
  const { value: root, infoSlice } = decodeBencode(buffer);
  if (!root || typeof root !== 'object' || !root.info || !infoSlice) {
    throw new Error('Invalid .torrent file: missing info dictionary');
  }

  const digest = await crypto.subtle.digest('SHA-1', infoSlice);
  const infoHash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const info = root.info;
  const name = info.name instanceof Uint8Array ? textDecoder.decode(info.name) : `torrent_${infoHash.slice(0, 8)}`;
  const pieceLength = Number(info['piece length'] || 0);

  const files = [];
  let totalLength = 0;
  if (Array.isArray(info.files)) {
    for (const f of info.files) {
      const pathParts = (f.path || []).map((p) => (p instanceof Uint8Array ? textDecoder.decode(p) : String(p)));
      const length = Number(f.length || 0);
      totalLength += length;
      files.push({ path: pathParts.join('/'), length });
    }
  } else {
    totalLength = Number(info.length || 0);
    files.push({ path: name, length: totalLength });
  }

  const trackers = [];
  if (root.announce instanceof Uint8Array) {
    trackers.push(textDecoder.decode(root.announce));
  }
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const t of tier) {
          if (t instanceof Uint8Array) {
            const url = textDecoder.decode(t);
            if (!trackers.includes(url)) trackers.push(url);
          }
        }
      }
    }
  }

  const webSeeds = [];
  if (root['url-list'] instanceof Uint8Array) {
    webSeeds.push(textDecoder.decode(root['url-list']));
  } else if (Array.isArray(root['url-list'])) {
    for (const u of root['url-list']) {
      if (u instanceof Uint8Array) webSeeds.push(textDecoder.decode(u));
    }
  }

  return {
    infoHash,
    name,
    pieceLength,
    totalLength,
    files,
    trackers,
    wssTrackers: trackers.filter((t) => /^wss?:\/\//i.test(t)),
    webSeeds: webSeeds.filter((u) => /^https?:\/\//i.test(u))
  };
}

export class TorrentManager {
  /**
   * @param {object} opts
   * @param {(item: object) => void} opts.onUpdate
   * @param {(item: object, mimeType: string) => Promise<void>} opts.onFinalize
   * @param {(msg: object) => Promise<any>} opts.sendToOffscreen
   */
  constructor({ onUpdate, onFinalize, sendToOffscreen }) {
    this.onUpdate = onUpdate;
    this.onFinalize = onFinalize;
    this.sendToOffscreen = sendToOffscreen;
    this.activeTorrents = new Map();
  }

  /**
   * Starts a torrent download from a magnet:? URI.
   * @param {string} magnetUri
   */
  async addMagnet(magnetUri) {
    const meta = parseMagnetUri(magnetUri);
    return this._startTorrent({
      id: `tor_${meta.infoHash.slice(0, 12)}_${Date.now()}`,
      sourceType: 'magnet',
      magnetUri,
      infoHash: meta.infoHash,
      filename: meta.name,
      totalBytes: 0,
      trackers: meta.trackers,
      wssTrackers: meta.wssTrackers,
      webSeeds: meta.webSeeds,
      files: []
    });
  }

  /**
   * Starts a torrent download from a .torrent ArrayBuffer (or base64 / byte array).
   * @param {ArrayBuffer|Uint8Array} bytes
   */
  async addTorrentBuffer(bytes) {
    const meta = await parseTorrentFile(bytes);
    return this._startTorrent({
      id: `tor_${meta.infoHash.slice(0, 12)}_${Date.now()}`,
      sourceType: 'torrent',
      infoHash: meta.infoHash,
      filename: meta.name,
      totalBytes: meta.totalLength,
      trackers: meta.trackers,
      wssTrackers: meta.wssTrackers,
      webSeeds: meta.webSeeds,
      files: meta.files
    });
  }

  async _startTorrent(meta) {
    const settings = await getSettings();
    const effectiveUploadKbps = settings.torrentMaxUploadKbps > 0 ? settings.torrentMaxUploadKbps : 15;
    const item = {
      id: meta.id,
      type: 'torrent',
      infoHash: meta.infoHash,
      magnetUri: meta.magnetUri || null,
      filename: meta.filename,
      status: 'downloading',
      totalBytes: meta.totalBytes || 0,
      downloadedBytes: 0,
      speedBps: 0,
      uploadKbpsLimit: effectiveUploadKbps,
      stopSeedingOnComplete: true,
      peers: 0,
      wssTrackers: meta.wssTrackers,
      webSeeds: meta.webSeeds,
      files: meta.files,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await saveDownload(item);
    this.onUpdate(item);

    const abortController = new AbortController();
    this.activeTorrents.set(item.id, { abortController, item });

    this._runTorrentTransfer(item, abortController.signal);
    return item;
  }

  async pauseTorrent(id) {
    const job = this.activeTorrents.get(id);
    if (job) {
      job.item.status = 'paused';
      job.item.speedBps = 0;
      job.abortController.abort('paused');
      this.activeTorrents.delete(id);
      await this.sendToOffscreen?.({ target: 'offscreen', type: 'TORRENT_STOP', id }).catch(() => {});
      await saveDownload(job.item);
      this.onUpdate(job.item);
      return job.item;
    }
    return null;
  }

  async cancelTorrent(id) {
    await this.pauseTorrent(id);
    const list = await getDownloads();
    const found = list.find((d) => d.id === id);
    if (found) {
      found.status = 'cancelled';
      found.speedBps = 0;
      await saveDownload(found);
      this.onUpdate(found);
    }
    await ChunkStore.deleteChunks(id).catch(() => {});
  }

  async _runTorrentTransfer(item, signal) {
    try {
      // 1. Connect WebSocket trackers / WebRTC peers via offscreen worker if WSS trackers exist
      if (item.wssTrackers.length > 0 && this.sendToOffscreen) {
        const peerStatus = await this.sendToOffscreen({
          target: 'offscreen',
          type: 'TORRENT_ANNOUNCE',
          id: item.id,
          infoHash: item.infoHash,
          wssTrackers: item.wssTrackers,
          uploadLimitKbps: item.uploadKbpsLimit,
          stopSeedingOnComplete: item.stopSeedingOnComplete
        }).catch(() => ({ peers: 0 }));
        if (peerStatus?.peers) {
          item.peers = peerStatus.peers;
          this.onUpdate(item);
        }
      }

      // 2. If BEP 19 WebSeeds are available, stream directly into ChunkStore
      if (item.webSeeds.length > 0) {
        const seedUrl = item.webSeeds[0];
        const res = await fetch(seedUrl, { signal });
        if (!res.ok) throw new Error(`WebSeed HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length') || item.totalBytes || 0);
        if (total > 0) item.totalBytes = total;

        const reader = res.body.getReader();
        const chunks = [];
        let downloaded = 0;
        let lastTime = Date.now();
        let lastBytes = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.byteLength) {
            chunks.push(value);
            downloaded += value.byteLength;
            item.downloadedBytes = downloaded;
            const now = Date.now();
            if (now - lastTime >= 400) {
              item.speedBps = Math.round(((downloaded - lastBytes) * 1000) / (now - lastTime));
              lastTime = now;
              lastBytes = downloaded;
              this.onUpdate(item);
            }
          }
        }

        const totalLen = chunks.reduce((a, c) => a + c.byteLength, 0);
        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        await ChunkStore.saveChunk(item.id, 0, merged);

        item.status = 'assembling';
        item.speedBps = 0;
        await saveDownload(item);
        this.onUpdate(item);

        await this.onFinalize(item, 'application/octet-stream');

        // Enforce Download-only mode post-completion
        if (item.stopSeedingOnComplete && this.sendToOffscreen) {
          await this.sendToOffscreen({ target: 'offscreen', type: 'TORRENT_STOP', id: item.id }).catch(() => {});
        }

        item.status = 'completed';
        item.completedAt = Date.now();
        await saveDownload(item);
        this.onUpdate(item);
        this.activeTorrents.delete(item.id);
        return;
      }

      // 3. Without WebSeeds, keep active WebRTC/WSS swarm status until peers deliver pieces or user pauses
      if (item.wssTrackers.length === 0) {
        item.status = 'paused';
        item.error = 'No WebSocket (wss://) trackers or BEP 19 WebSeeds found in magnet/torrent (browser sandbox cannot open raw UDP/TCP trackers).';
        await saveDownload(item);
        this.onUpdate(item);
        this.activeTorrents.delete(item.id);
      } else {
        item.status = 'downloading';
        await saveDownload(item);
        this.onUpdate(item);
      }
    } catch (err) {
      this.activeTorrents.delete(item.id);
      if (signal.aborted) return;
      item.status = 'error';
      item.speedBps = 0;
      item.error = err?.message || String(err);
      await saveDownload(item);
      this.onUpdate(item);
    }
  }
}
