// SPDX-License-Identifier: GPL-3.0
import { ext, callApi } from '../../utils/compat.js';
import { EXTENSION_VERSION } from '../../utils/build-config.js';
import { applyI18n, formatBytes, formatSpeed, loadLocale, t } from '../shared/i18n.js';

const els = {
  dashboardBtn: document.getElementById('dashboardBtn'),
  settingsBtn: document.getElementById('settingsBtn'),
  homeBtn: document.getElementById('homeBtn'),
  tosCard: document.getElementById('tosCard'),
  acceptTosBtn: document.getElementById('acceptTosBtn'),
  mainView: document.getElementById('mainView'),
  settingsView: document.getElementById('settingsView'),
  onboardingBanner: document.getElementById('onboardingBanner'),
  dismissOnboardingBtn: document.getElementById('dismissOnboardingBtn'),
  addForm: document.getElementById('addForm'),
  urlInput: document.getElementById('urlInput'),
  addError: document.getElementById('addError'),
  downloadsList: document.getElementById('downloadsList'),
  emptyDownloads: document.getElementById('emptyDownloads'),
  clearDoneBtn: document.getElementById('clearDoneBtn'),
  quickSnifferToggle: document.getElementById('quickSnifferToggle'),
  snifferStatusNote: document.getElementById('snifferStatusNote'),
  mediaList: document.getElementById('mediaList'),
  langSelect: document.getElementById('langSelect'),
  optIntercept: document.getElementById('optIntercept'),
  optShelf: document.getElementById('optShelf'),
  optSniffer: document.getElementById('optSniffer'),
  connChips: document.getElementById('connChips'),
  optStopSeeding: document.getElementById('optStopSeeding'),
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

function renderDownloads() {
  const list = state.downloads || [];
  els.downloadsList.replaceChildren();
  els.emptyDownloads.hidden = list.length > 0;

  for (const item of list.slice(0, 8)) {
    const pct = item.totalBytes > 0
      ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100))
      : (item.status === 'completed' ? 100 : 0);

    const card = document.createElement('div');
    card.className = 'dl-item';

    const top = document.createElement('div');
    top.className = 'dl-top';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'dl-name';
    nameSpan.title = item.filename || '';
    nameSpan.textContent = item.filename || '';

    const badge = document.createElement('span');
    const badgeClass = item.status === 'completed' ? ' ok' : item.status === 'error' ? ' warn' : '';
    badge.className = `dl-badge${badgeClass}`;
    badge.textContent = item.status === 'downloading' ? `${pct}%` : (item.status || '');
    top.append(nameSpan, badge);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = `progress-fill${item.status === 'completed' ? ' ok' : ''}`;
    fill.style.width = `${pct}%`;
    track.appendChild(fill);

    const meta = document.createElement('div');
    meta.className = 'dl-meta';

    const infoSpan = document.createElement('span');
    const sizeText = `${formatBytes(item.downloadedBytes)}${item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}`;
    const rateText = item.status === 'downloading' ? formatSpeed(item.speedBps) : (item.type || 'http').toUpperCase();
    infoSpan.textContent = `${sizeText} · ${rateText}`;

    const actions = document.createElement('div');
    actions.className = 'dl-actions';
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

    meta.append(infoSpan, actions);
    card.append(top, track, meta);
    els.downloadsList.appendChild(card);
  }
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
  els.quickSnifferToggle.checked = enabled;
  els.mediaList.replaceChildren();

  if (!enabled) {
    els.snifferStatusNote.textContent = t('mediaSnifferOffNote');
    els.snifferStatusNote.hidden = false;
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

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  els.langSelect.value = s.language || 'auto';
  els.optIntercept.checked = Boolean(s.isInterceptionEnabled);
  els.optShelf.checked = Boolean(s.disableNativeShelf);
  els.optSniffer.checked = Boolean(s.isMediaSnifferEnabled);
  els.optStopSeeding.checked = Boolean(s.torrentStopSeedingOnComplete);
  els.onboardingBanner.hidden = Boolean(s.onboardingDismissed);

  for (const btn of els.connChips.querySelectorAll('button')) {
    btn.classList.toggle('on', Number(btn.dataset.conn) === Number(s.maxConnections));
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

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

// ===== Event Bindings =====

els.verPill.textContent = `v${EXTENSION_VERSION}`;
els.dashboardBtn.addEventListener('click', () => sendBg({ type: 'OPEN_DASHBOARD' }));
els.settingsBtn.addEventListener('click', () => showView(true));
els.homeBtn.addEventListener('click', () => showView(false));

els.acceptTosBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: 'ACCEPT_TOS' });
  if (res?.ok) {
    state.settings = res.settings;
    showView(false);
    renderSettings();
  }
});

els.dismissOnboardingBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: 'DISMISS_ONBOARDING' });
  if (res?.ok) {
    state.settings = res.settings;
    els.onboardingBanner.hidden = true;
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
  await refreshState();
});

els.clearDoneBtn.addEventListener('click', async () => {
  await sendBg({ type: 'CLEAR_COMPLETED' });
  await refreshState();
});

els.quickSnifferToggle.addEventListener('change', (e) => updateSetting({ isMediaSnifferEnabled: e.target.checked }));
els.langSelect.addEventListener('change', (e) => updateSetting({ language: e.target.value }));
els.optIntercept.addEventListener('change', (e) => updateSetting({ isInterceptionEnabled: e.target.checked }));
els.optShelf.addEventListener('change', (e) => updateSetting({ disableNativeShelf: e.target.checked }));
els.optSniffer.addEventListener('change', (e) => updateSetting({ isMediaSnifferEnabled: e.target.checked }));
els.optStopSeeding.addEventListener('change', (e) => updateSetting({ torrentStopSeedingOnComplete: e.target.checked }));

els.connChips.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-conn]');
  if (!btn) return;
  updateSetting({ maxConnections: Number(btn.dataset.conn) });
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
