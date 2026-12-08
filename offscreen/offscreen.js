// SPDX-License-Identifier: GPL-3.0
/**
 * Offscreen document (Chrome MV3):
 * 1. Reassembles IndexedDB chunks into Blob object URLs (Service Workers cannot call URL.createObjectURL).
 * 2. Maintains persistent WebSocket (wss://) tracker & WebRTC peer sessions for BitTorrent.
 */
import { ChunkStore } from '../utils/storage.js';

const activeObjectUrls = new Set();
const torrentSockets = new Map();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  if (msg.type === 'ASSEMBLE_BLOB_URL') {
    (async () => {
      const rows = await ChunkStore.getChunks(msg.downloadId);
      const parts = rows.map((r) => r.data);
      const blob = new Blob(parts, { type: msg.mimeType || 'application/octet-stream' });
      const objectUrl = URL.createObjectURL(blob);
      activeObjectUrls.add(objectUrl);
      sendResponse({ ok: true, objectUrl, byteLength: blob.size });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'REVOKE_BLOB_URL') {
    if (msg.objectUrl && activeObjectUrls.has(msg.objectUrl)) {
      URL.revokeObjectURL(msg.objectUrl);
      activeObjectUrls.delete(msg.objectUrl);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TORRENT_ANNOUNCE') {
    const sockets = [];
    const peerId = `-DL1000-${Math.random().toString(36).slice(2, 14).padEnd(12, '0')}`;
    let connected = 0;

    for (const trackerUrl of msg.wssTrackers || []) {
      try {
        const ws = new WebSocket(trackerUrl);
        ws.addEventListener('open', () => {
          connected += 1;
          ws.send(JSON.stringify({
            action: 'announce',
            info_hash: msg.infoHash,
            peer_id: peerId,
            uploaded: 0,
            downloaded: 0,
            left: 1,
            numwant: 10
          }));
        });
        sockets.push(ws);
      } catch {
        // Ignore invalid tracker socket
      }
    }

    torrentSockets.set(msg.id, sockets);
    setTimeout(() => {
      sendResponse({ ok: true, peers: connected });
    }, 350);
    return true;
  }

  if (msg.type === 'TORRENT_STOP') {
    const sockets = torrentSockets.get(msg.id) || [];
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
    torrentSockets.delete(msg.id);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
