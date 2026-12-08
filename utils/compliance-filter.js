// SPDX-License-Identifier: GPL-3.0
/**
 * Store policy and DRM compliance filter.
 * - Excludes YouTube / googlevideo domains on Chrome Web Store builds (`TARGET_STORE === 'chrome'`).
 * - Detects DRM protection in HLS/DASH manifests and blocks any encrypted/DRM streams.
 */
import { TARGET_STORE } from './build-config.js';
import { isFirefox } from './compat.js';

const CHROME_BLOCKED_MEDIA_HOSTS = [
  'youtube.com',
  'youtu.be',
  'googlevideo.com',
  'youtube-nocookie.com',
  'ytimg.com'
];

const DRM_SYSTEM_PATTERNS = [
  { name: 'Widevine', regex: /widevine|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i },
  { name: 'FairPlay', regex: /fairplay|skd:\/\/|com\.apple\.streamingkeydelivery/i },
  { name: 'PlayReady', regex: /playready|9a04f079-9840-4286-ab92-e65be0885f95/i },
  { name: 'ClearKey', regex: /clearkey|e2719d58-a985-b3c9-781a-b030af78d30e/i }
];

/**
 * Checks whether a hostname matches a base domain or any of its subdomains.
 * @param {string} hostname
 * @param {string} baseDomain
 * @returns {boolean}
 */
function matchesDomain(hostname, baseDomain) {
  const h = hostname.toLowerCase();
  const b = baseDomain.toLowerCase();
  return h === b || h.endsWith(`.${b}`);
}

/**
 * Validates whether a media URL is eligible for sniffer detection/download under target store policy.
 * @param {string} rawUrl
 * @param {string} [targetStore]
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function isUrlAllowedForMedia(rawUrl, targetStore = (isFirefox() ? 'firefox' : TARGET_STORE)) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { allowed: false, reason: 'invalid_url' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: 'unsupported_protocol' };
  }

  if (targetStore === 'chrome') {
    for (const domain of CHROME_BLOCKED_MEDIA_HOSTS) {
      if (matchesDomain(parsed.hostname, domain)) {
        return { allowed: false, reason: 'youtube_chrome_policy' };
      }
    }
  }

  return { allowed: true };
}

/**
 * Inspects HLS or DASH manifest text for DRM/encryption markers.
 * Never bypasses or decrypts DRM; returns `{ hasDrm: true, system }` if any protection is found.
 * @param {string} manifestText
 * @param {'hls'|'dash'|'auto'} [type='auto']
 * @returns {{ hasDrm: boolean, system?: string }}
 */
export function detectDrmInManifest(manifestText, type = 'auto') {
  if (!manifestText || typeof manifestText !== 'string') {
    return { hasDrm: false };
  }

  const isHls = type === 'hls' || (type === 'auto' && manifestText.includes('#EXTM3U'));
  const isDash = type === 'dash' || (type === 'auto' && /<MPD[\s>]/i.test(manifestText));

  if (isHls) {
    const lines = manifestText.split(/\r?\n/);
    for (const line of lines) {
      if (line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-SESSION-KEY')) {
        if (/METHOD=NONE/i.test(line)) continue;
        for (const sys of DRM_SYSTEM_PATTERNS) {
          if (sys.regex.test(line)) {
            return { hasDrm: true, system: sys.name };
          }
        }
        if (/METHOD=(SAMPLE-AES|SAMPLE-AES-CTR|SAMPLE-AES-CENC|AES-128)/i.test(line)) {
          return { hasDrm: true, system: 'HLS-Encrypted' };
        }
      }
    }
  }

  if (isDash) {
    for (const sys of DRM_SYSTEM_PATTERNS) {
      if (sys.regex.test(manifestText)) {
        return { hasDrm: true, system: sys.name };
      }
    }
    if (/<ContentProtection\b/i.test(manifestText) || /cenc:default_KID/i.test(manifestText)) {
      return { hasDrm: true, system: 'DASH-ContentProtection' };
    }
  }

  return { hasDrm: false };
}
