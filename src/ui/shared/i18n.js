// SPDX-License-Identifier: GPL-3.0
/**
 * Lightweight UI localization helper matching ChromeStore-C.V.-main's _locales pattern.
 */
import { ext } from '../../utils/compat.js';

let activeMessages = {};

/**
 * Loads translation messages for `'auto'`, `'it'`, or `'en'`.
 * @param {string} [lang='auto']
 */
export async function loadLocale(lang = 'auto') {
  let resolved = lang;
  if (!resolved || resolved === 'auto') {
    const uiLang = (ext?.i18n?.getUILanguage?.() || navigator.language || 'en').toLowerCase();
    resolved = uiLang.startsWith('it') ? 'it' : 'en';
  }

  try {
    const url = ext?.runtime?.getURL
      ? ext.runtime.getURL(`_locales/${resolved}/messages.json`)
      : `../../_locales/${resolved}/messages.json`;
    const res = await fetch(url);
    if (res.ok) {
      activeMessages = await res.json();
      return resolved;
    }
  } catch {
    // Fallback to chrome.i18n
  }
  activeMessages = {};
  return resolved;
}

/**
 * Returns translated message string.
 * @param {string} key
 * @param {string} [fallback='']
 * @returns {string}
 */
export function t(key, fallback = '') {
  if (activeMessages[key]?.message) {
    return activeMessages[key].message;
  }
  const nativeMsg = ext?.i18n?.getMessage?.(key);
  return nativeMsg || fallback || key;
}

/**
 * Applies translations across DOM elements with data-i18n attributes.
 * @param {ParentNode} [root=document]
 */
export function applyI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    const txt = t(key, el.textContent);
    if (txt) el.textContent = txt;
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    const txt = t(key, el.getAttribute('title') || '');
    if (txt) el.setAttribute('title', txt);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    const txt = t(key, el.getAttribute('placeholder') || '');
    if (txt) el.setAttribute('placeholder', txt);
  }
}

/**
 * Formats byte sizes cleanly.
 * @param {number} bytes
 */
export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

/**
 * Formats speed in B/s.
 * @param {number} bps
 */
export function formatSpeed(bps) {
  if (!bps || bps <= 0) return '0 KB/s';
  return `${formatBytes(bps)}/s`;
}
