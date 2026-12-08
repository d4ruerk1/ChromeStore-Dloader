// SPDX-License-Identifier: GPL-3.0
import { ext, callApi } from '../../utils/compat.js';
import { EXTENSION_VERSION } from '../../utils/build-config.js';
import { applyI18n, formatBytes, formatSpeed, loadLocale, t } from '../shared/i18n.js';

const KOFI_URL = 'https://ko-fi.com/d4ruerk1';

const els = {
  settingsBtn: document.getElementById('settingsBtn'),
  homeBtn: document.getElementById('homeBtn'),
  coffeeBtn: document.getElementById('coffeeBtn'),
  tosCard: document.getElementById('tosCard'),
  acceptTosBtn: document.getElementById('acceptTosBtn'),
  mainView: document.getElementById('mainView'),
  settingsView: document.getElementById('settingsView'),
  mediaSection: document.getElementById('mediaSection'),
  snifferStatusNote: document.getElementById('snifferStatusNote'),
  mediaList: document.getElementById('mediaList'),
  downloadsList: document.getElementById('downloadsList'),
  emptyDownloads: document.getElementById('emptyDownloads'),
  clearDoneBtn: document.getElementById('clearDoneBtn'),
  addForm: document.getElementById('addForm'),
  urlInput: document.getElementById('urlInput'),
  addError: document.getElementById('addError'),
  langSelect: document.getElementById('langSelect'),
  optIntercept: document.getElementById('optIntercept'),
  optShelf: document.getElementById('optShelf'),
  optSniffer: document.getElementById('optSniffer'),
  connChips: document.getElementById('connChips'),
  dlLimitDec: document.getElementById('dlLimitDec'),
  optDownloadLimit: document.getElementById('optDownloadLimit'),
  dlLimitInc: document.getElementById('dlLimitInc'),
  ulLimitDec: document.getElementById('ulLimitDec'),
  optUploadLimit: document.getElementById('optUploadLimit'),
  ulLimitInc: document.getElementById('ulLimitInc'),
  verPill: document.getElementById('verPill')
};

let state = {
  settings: null,
  downloads: [],
  targetStore: 'chrome',
  inSettings: false
};

async function sendBg(msg) {
  return callApi(ext.runtime, 'sendMessage', msg);
}

function showView(inSettings) {
  state.inSettings = inSettings;
  if (!state.settings?.tosAccepted) {
    els.tosCard.hidden = false;
    els.mainView.hidden = true;
    els.settingsView.hidden = true;
    return;
  }
  els.tosCard.hidden = true;
  els.mainView.hidden = inSettings;
  els.settingsView.hidden = !inSettings;
  els.settingsBtn.hidden = inSettings;
  els.homeBtn.hidden = !inSettings;
}

function isActiveStatus(status) {
  return status === 'downloading' || status === 'paused' || status === 'assembling' || status === 'queued';
}

function createDownloadCard(item) {
  const card = document.createElement('div');
  card.className = 'dl-item';
  card.dataset.dlId = item.id;

  const top = document.createElement('div');
  top.className = 'dl-top';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'dl-name';

  const badge = document.createElement('span');
  badge.className = 'dl-badge';
  top.append(nameSpan, badge);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = 'progress-fill';
  track.appendChild(fill);

  const meta = document.createElement('div');
  meta.className = 'dl-meta';

  const infoSpan = document.createElement('span');
  infoSpan.className = 'dl-info';

  const actions = document.createElement('div');
  actions.className = 'dl-actions';

  meta.append(infoSpan, actions);
  card.append(top, track, meta);
  patchDownloadCard(card, item);
  return card;
}

function patchDownloadCard(card, item) {
  const pct = item.totalBytes > 0
    ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100))
    : (item.status === 'completed' ? 100 : 0);

  const nameSpan = card.querySelector('.dl-name');
  if (nameSpan.textContent !== (item.filename || '')) {
    nameSpan.title = item.filename || '';
    nameSpan.textContent = item.filename || '';
  }

  const badge = card.querySelector('.dl-badge');
  const badgeClass = item.status === 'completed' ? ' ok' : item.status === 'error' ? ' warn' : '';
  const nextBadgeClass = `dl-badge${badgeClass}`;
  if (badge.className !== nextBadgeClass) badge.className = nextBadgeClass;
  const nextBadgeText = item.status === 'downloading' ? `${pct}%` : (item.status || '');
  if (badge.textContent !== nextBadgeText) badge.textContent = nextBadgeText;

  const fill = card.querySelector('.progress-fill');
  const nextFillClass = `progress-fill${item.status === 'completed' ? ' ok' : ''}`;
  if (fill.className !== nextFillClass) fill.className = nextFillClass;
  const nextWidth = `${pct}%`;
  if (fill.style.width !== nextWidth) fill.style.width = nextWidth;

  const infoSpan = card.querySelector('.dl-info');
  const sizeText = `${formatBytes(item.downloadedBytes)}${item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}`;
  const rateText = item.status === 'downloading' ? formatSpeed(item.speedBps) : (item.type || 'http').toUpperCase();
  const nextInfo = `${sizeText} · ${rateText}`;
  if (infoSpan.textContent !== nextInfo) infoSpan.textContent = nextInfo;

  if (card.dataset.status !== item.status) {
    card.dataset.status = item.status;
    const actions = card.querySelector('.dl-actions');
    actions.replaceChildren();
    if (item.status === 'downloading') {
      actions.appendChild(makeMiniBtn('pause', 'Pause', '⏸', () => sendBg({ type: 'PAUSE_DOWNLOAD', id: item.id }).then(refreshState)));
    } else if (item.status === 'paused' && item.type === 'http') {
      actions.appendChild(makeMiniBtn('resume', 'Resume', '▶', () => sendBg({ type: 'RESUME_DOWNLOAD', id: item.id }).then(refreshState)));
    }
    if (item.status === 'downloading' || item.status === 'paused') {
      actions.appendChild(makeMiniBtn('cancel', 'Cancel', '✕', () => sendBg({ type: 'CANCEL_DOWNLOAD', id: item.id }).then(refreshState), true));
    } else {
      actions.appendChild(makeMiniBtn('remove', 'Remove', '✕', () => sendBg({ type: 'REMOVE_DOWNLOAD', id: item.id }).then(refreshState), true));
    }
  }
}

function renderDownloads() {
  const all = state.downloads || [];
  // Order active/in-progress downloads first, then finished/completed downloads
  const list = [
    ...all.filter((d) => isActiveStatus(d.status)),
    ...all.filter((d) => !isActiveStatus(d.status))
  ].slice(0, 12);

  els.emptyDownloads.hidden = list.length > 0;

  const existingById = new Map();
  for (const child of els.downloadsList.children) {
    existingById.set(child.dataset.dlId, child);
  }

  const targetIds = new Set(list.map((d) => d.id));
  for (const [id, node] of existingById.entries()) {
    if (!targetIds.has(id)) {
      node.remove();
      existingById.delete(id);
    }
  }

  list.forEach((item, index) => {
    let card = existingById.get(item.id);
    if (!card) {
      card = createDownloadCard(item);
    } else {
      patchDownloadCard(card, item);
    }
    const currentAtIdx = els.downloadsList.children[index];
    if (currentAtIdx !== card) {
      els.downloadsList.insertBefore(card, currentAtIdx || null);
    }
  });
}

function makeMiniBtn(i18nKey, fallback, symbol, onClick, isDanger = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `mini-btn${isDanger ? ' danger' : ''}`;
  btn.title = t(i18nKey, fallback);
  btn.textContent = symbol;
  btn.addEventListener('click', onClick);
  return btn;
}

async function renderMediaSniffer() {
  const enabled = Boolean(state.settings?.isMediaSnifferEnabled);
  els.mediaList.replaceChildren();

  // Only show the Media Sniffer section on the main screen if enabled in Settings
  els.mediaSection.hidden = !enabled;
  if (!enabled) {
    return;
  }

  const tabs = await callApi(ext.tabs, 'query', { active: true, currentWindow: true }).catch(() => []);
  const activeTab = tabs?.[0];
  if (!activeTab) {
    els.snifferStatusNote.textContent = t('mediaSnifferEmpty');
    els.snifferStatusNote.hidden = false;
    return;
  }

  const res = await sendBg({
    type: 'GET_TAB_MEDIA',
    tabId: activeTab.id,
    tabUrl: activeTab.url || ''
  });

  if (res?.blockedByStorePolicy) {
    els.snifferStatusNote.textContent = t('mediaSnifferYoutubeBlocked');
    els.snifferStatusNote.hidden = false;
    return;
  }

  const items = res?.items || [];
  if (items.length === 0) {
    els.snifferStatusNote.textContent = t('mediaSnifferEmpty');
    els.snifferStatusNote.hidden = false;
    return;
  }

  els.snifferStatusNote.hidden = true;
  for (const media of items) {
    const row = document.createElement('div');
    row.className = 'media-row';

    const badge = document.createElement('span');
    badge.className = 'dl-badge';
    badge.textContent = (media.kind || '').toUpperCase();

    const label = document.createElement('span');
    label.className = 'media-label';
    label.title = media.url || '';
    label.textContent = media.label || '';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn-ghost slim-btn';
    dlBtn.type = 'button';
    dlBtn.textContent = t('download', 'Download');
    dlBtn.addEventListener('click', async () => {
      await sendBg({
        type: 'DOWNLOAD_MEDIA',
        url: media.url,
        kind: media.kind,
        filename: media.label,
        tabUrl: activeTab.url || ''
      });
      await refreshState();
    });

    row.append(badge, label, dlBtn);
    els.mediaList.appendChild(row);
  }
}

function applyStepperDisplay(inputEl, kbps) {
  const n = Number(kbps) || 0;
  if (n <= 0) {
    inputEl.value = t('autoLabel', 'Auto');
    inputEl.classList.add('is-auto');
  } else {
    inputEl.value = String(n);
    inputEl.classList.remove('is-auto');
  }
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  els.langSelect.value = s.language || 'auto';
  els.optIntercept.checked = Boolean(s.isInterceptionEnabled);
  els.optShelf.checked = Boolean(s.disableNativeShelf);
  els.optSniffer.checked = Boolean(s.isMediaSnifferEnabled);
  applyStepperDisplay(els.optDownloadLimit, s.downloadLimitKbps);
  applyStepperDisplay(els.optUploadLimit, s.torrentMaxUploadKbps);

  const activeConn = String(s.connectionsMode || 'auto').toLowerCase();
  for (const btn of els.connChips.querySelectorAll('button')) {
    btn.classList.toggle('on', String(btn.dataset.conn).toLowerCase() === activeConn);
  }
}

async function refreshState() {
  const res = await sendBg({ type: 'GET_STATE' });
  if (!res?.ok) return;
  state.settings = res.settings;
  state.downloads = res.downloads || [];
  state.targetStore = res.targetStore || 'chrome';

  await loadLocale(state.settings.language);
  applyI18n();
  showView(state.inSettings);
  renderSettings();
  renderDownloads();
  await renderMediaSniffer();
}

async function updateSetting(patch) {
  const res = await sendBg({ type: 'UPDATE_SETTINGS', patch });
  if (res?.ok) {
    state.settings = res.settings;
    if ('language' in patch) {
      await loadLocale(state.settings.language);
      applyI18n();
    }
    renderSettings();
    await renderMediaSniffer();
  }
}

function bindSpeedStepper({ inputEl, decBtn, incBtn, settingKey, step, firstStep }) {
  const commitRaw = (raw) => {
    const trimmed = String(raw ?? '').trim().toLowerCase();
    const val = (trimmed === '' || trimmed === 'auto') ? 0 : Number(trimmed);
    const next = (!Number.isFinite(val) || val <= 0) ? 0 : Math.round(val);
    updateSetting({ [settingKey]: next });
  };

  decBtn.addEventListener('click', () => {
    const cur = Number(state.settings?.[settingKey] || 0);
    const next = cur <= 0 ? 0 : Math.max(0, cur - step);
    updateSetting({ [settingKey]: next });
  });

  incBtn.addEventListener('click', () => {
    const cur = Number(state.settings?.[settingKey] || 0);
    const next = cur <= 0 ? firstStep : cur + step;
    updateSetting({ [settingKey]: next });
  });

  inputEl.addEventListener('focus', () => {
    const cur = Number(state.settings?.[settingKey] || 0);
    if (cur <= 0) inputEl.value = '0';
    inputEl.select();
  });

  inputEl.addEventListener('change', () => commitRaw(inputEl.value));
  inputEl.addEventListener('blur', () => commitRaw(inputEl.value));
}

// ===== Event Bindings =====

els.verPill.textContent = `v${EXTENSION_VERSION}`;
els.settingsBtn.addEventListener('click', () => showView(true));
els.homeBtn.addEventListener('click', () => showView(false));
els.coffeeBtn.addEventListener('click', () => {
  callApi(ext.tabs, 'create', { url: KOFI_URL }).catch(() => {
    window.open(KOFI_URL, '_blank', 'noopener,noreferrer');
  });
});

els.acceptTosBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: 'ACCEPT_TOS' });
  if (res?.ok) {
    state.settings = res.settings;
    showView(false);
    renderSettings();
    await renderMediaSniffer();
  }
});

els.addForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.addError.hidden = true;
  const url = els.urlInput.value.trim();
  if (!url) return;
  const res = await sendBg({ type: 'ADD_DOWNLOAD', url });
  if (!res?.ok) {
    els.addError.textContent = res?.error || 'Failed to add download';
    els.addError.hidden = false;
    return;
  }
  els.urlInput.value = '';
  showView(false);
  await refreshState();
});

els.clearDoneBtn.addEventListener('click', async () => {
  await sendBg({ type: 'CLEAR_COMPLETED' });
  await refreshState();
});

els.langSelect.addEventListener('change', (e) => updateSetting({ language: e.target.value }));
els.optIntercept.addEventListener('change', (e) => updateSetting({ isInterceptionEnabled: e.target.checked }));
els.optShelf.addEventListener('change', (e) => updateSetting({ disableNativeShelf: e.target.checked }));
els.optSniffer.addEventListener('change', (e) => updateSetting({ isMediaSnifferEnabled: e.target.checked }));

bindSpeedStepper({
  inputEl: els.optDownloadLimit,
  decBtn: els.dlLimitDec,
  incBtn: els.dlLimitInc,
  settingKey: 'downloadLimitKbps',
  step: 100,
  firstStep: 100
});

bindSpeedStepper({
  inputEl: els.optUploadLimit,
  decBtn: els.ulLimitDec,
  incBtn: els.ulLimitInc,
  settingKey: 'torrentMaxUploadKbps',
  step: 10,
  firstStep: 10
});

els.connChips.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-conn]');
  if (!btn) return;
  const val = btn.dataset.conn === 'auto' ? 'auto' : Number(btn.dataset.conn);
  updateSetting({ connectionsMode: val });
});

ext?.runtime?.onMessage?.addListener((msg) => {
  if (msg?.type === 'DOWNLOAD_UPDATED' && msg.item) {
    const idx = state.downloads.findIndex((d) => d.id === msg.item.id);
    if (idx >= 0) state.downloads[idx] = msg.item;
    else state.downloads.unshift(msg.item);
    renderDownloads();
  }
});

refreshState();
