// SPDX-License-Identifier: GPL-3.0
/**
 * Opt-in Media Sniffer using non-blocking webRequest.onHeadersReceived.
 * STRICT COMPLIANCE:
 * - Disabled by default (`isMediaSnifferEnabled === false`).
 * - Does NOT register any `webRequest` listener until explicitly enabled by the user.
 * - Filters out YouTube/googlevideo on Chrome Web Store builds via compliance-filter.js.
 * - Never bypasses DRM or encrypted streams.
 */
import { ext } from '../utils/compat.js';
import { isUrlAllowedForMedia } from '../utils/compliance-filter.js';
import { TARGET_STORE } from '../utils/build-config.js';

const MEDIA_MIME_MAP = new Map([
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['application/vnd.apple.mpegurl', 'hls'],
  ['application/x-mpegurl', 'hls'],
  ['audio/mpegurl', 'hls'],
  ['application/dash+xml', 'dash']
]);

export class MediaSniffer {
  constructor() {
    this.enabled = false;
    /** @type {Map<number, Map<string, object>>} */
    this.tabMedia = new Map();
    this._onHeadersReceived = this._handleHeaders.bind(this);
    this._onTabRemoved = (tabId) => this.tabMedia.delete(tabId);
    this._onBeforeNavigate = (tabId, changeInfo) => {
      if (changeInfo?.status === 'loading' && changeInfo?.url) {
        this.tabMedia.delete(tabId);
      }
    };
  }

  /**
   * Initializes tab cleanup listeners (no webRequest attached unless enabled === true).
   * @param {boolean} initialEnabled
   */
  init(initialEnabled) {
    if (ext?.tabs?.onRemoved) {
      ext.tabs.onRemoved.addListener(this._onTabRemoved);
    }
    if (ext?.tabs?.onUpdated) {
      ext.tabs.onUpdated.addListener(this._onBeforeNavigate);
    }
    if (initialEnabled === true) {
      this.setEnabled(true);
    }
  }

  /**
   * Dynamically attaches or detaches the webRequest listener.
   * @param {boolean} enabled
   */
  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this.enabled) return;
    this.enabled = next;

    const wr = ext?.webRequest?.onHeadersReceived;
    if (!wr) return;

    if (next) {
      if (!wr.hasListener(this._onHeadersReceived)) {
        wr.addListener(
          this._onHeadersReceived,
          { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
          ['responseHeaders']
        );
      }
    } else {
      if (wr.hasListener(this._onHeadersReceived)) {
        wr.removeListener(this._onHeadersReceived);
      }
      this.tabMedia.clear();
    }
  }

  /**
   * Returns detected non-DRM media streams for a given tabId.
   * @param {number} tabId
   * @param {string} [tabUrl]
   */
  getMediaForTab(tabId, tabUrl = '') {
    const storeCheck = tabUrl ? isUrlAllowedForMedia(tabUrl, TARGET_STORE) : { allowed: true };
    const map = this.tabMedia.get(tabId);
    return {
      enabled: this.enabled,
      blockedByStorePolicy: !storeCheck.allowed && storeCheck.reason === 'youtube_chrome_policy',
      items: map ? Array.from(map.values()) : []
    };
  }

  _handleHeaders(details) {
    if (!this.enabled || details.tabId < 0) return;

    const urlCheck = isUrlAllowedForMedia(details.url, TARGET_STORE);
    if (!urlCheck.allowed) return;

    const initiator = details.initiator || details.documentUrl || '';
    if (initiator) {
      const initCheck = isUrlAllowedForMedia(initiator, TARGET_STORE);
      if (!initCheck.allowed) return;
    }

    const headers = details.responseHeaders || [];
    let contentType = '';
    let contentLength = 0;

    for (const h of headers) {
      const name = (h.name || '').toLowerCase();
      if (name === 'content-type') {
        contentType = (h.value || '').split(';')[0].trim().toLowerCase();
      } else if (name === 'content-length') {
        contentLength = Number(h.value || 0);
      }
    }

    let kind = MEDIA_MIME_MAP.get(contentType) || null;
    if (!kind) {
      if (/\.m3u8(\?|$)/i.test(details.url)) kind = 'hls';
      else if (/\.mpd(\?|$)/i.test(details.url)) kind = 'dash';
      else if (/\.mp4(\?|$)/i.test(details.url)) kind = 'mp4';
      else if (/\.webm(\?|$)/i.test(details.url)) kind = 'webm';
    }

    if (!kind) return;

    // Ignore tiny initialization/tracking fragments (< 40 KB) for direct progressive mp4/webm
    if ((kind === 'mp4' || kind === 'webm') && contentLength > 0 && contentLength < 40 * 1024) {
      return;
    }

    let map = this.tabMedia.get(details.tabId);
    if (!map) {
      map = new Map();
      this.tabMedia.set(details.tabId, map);
    }

    if (!map.has(details.url)) {
      let label = details.url;
      try {
        const u = new URL(details.url);
        label = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
      } catch {
        // Keep raw
      }
      map.set(details.url, {
        url: details.url,
        kind,
        contentType: contentType || kind,
        sizeBytes: contentLength,
        label,
        detectedAt: Date.now()
      });
    }
  }
}
