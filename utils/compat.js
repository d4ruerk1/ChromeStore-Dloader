// SPDX-License-Identifier: GPL-3.0
/**
 * Cross-browser WebExtension API compatibility layer (Chrome MV3, Brave, Firefox).
 * Mirrors `webextension-polyfill` promise semantics without external runtime deps.
 */

const rawBrowser = typeof globalThis.browser !== 'undefined' ? globalThis.browser : null;
const rawChrome = typeof globalThis.chrome !== 'undefined' ? globalThis.chrome : null;

if (typeof globalThis.browser === 'undefined' && rawChrome) {
  globalThis.browser = rawChrome;
}

/**
 * Returns the active extension API root (`browser` or `chrome`).
 * @returns {any}
 */
export function getExtApi() {
  return rawBrowser || rawChrome || null;
}

/**
 * Detects whether the current runtime is Mozilla Firefox (Gecko).
 * @returns {boolean}
 */
export function isFirefox() {
  if (typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent)) {
    return true;
  }
  const api = getExtApi();
  try {
    const url = api?.runtime?.getURL?.('');
    return typeof url === 'string' && url.startsWith('moz-extension://');
  } catch {
    return false;
  }
}

/**
 * Invokes an extension API method using Promises even if the browser only supports callbacks.
 * @param {object} namespaceObj
 * @param {string} methodName
 * @param {...any} args
 * @returns {Promise<any>}
 */
export function callApi(namespaceObj, methodName, ...args) {
  if (!namespaceObj || typeof namespaceObj[methodName] !== 'function') {
    return Promise.reject(new Error(`API method ${methodName} is unavailable`));
  }
  if (rawBrowser) {
    return Promise.resolve(namespaceObj[methodName](...args));
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = namespaceObj[methodName](...args, (result) => {
        const err = rawChrome?.runtime?.lastError;
        if (err) {
          reject(new Error(err.message || String(err)));
        } else {
          resolve(result);
        }
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export const ext = getExtApi();
