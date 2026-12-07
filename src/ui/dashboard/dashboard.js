// SPDX-License-Identifier: GPL-3.0
import { ext, callApi } from '../../utils/compat.js';
import { EXTENSION_VERSION } from '../../utils/build-config.js';
import { applyI18n, formatBytes, formatSpeed, loadLocale, t } from '../shared/i18n.js';

const state = {
  settings: null,
  downloads: [],
  targetStore: 'chrome',
  activeTab: 'downloads',
  filter: 'all'
};

const els = {
  dashVerPill: document.getElementById('dashVerPill'),
  dashTosCard: document.getElementById('dashTosCard'),
  dashAcceptTosBtn: document.getElementById('dashAcceptTosBtn'),
  dashAddForm: document.getElementById('dashAddForm'),
  dashUrlInput: document.getElementById('dashUrlInput'),
  dashAddErr: document.getElementById('dashAddErr'),
  filterChips: document.getElementById('filterChips'),
  dashClearBtn: document.getElementById('dashClearBtn'),
  dashCountLabel: document.getElementById('dashCountLabel'),
  dashDownloadsList: document.getElementById('dashDownloadsList'),
  dashEmptyMsg: document.getElementById('dashEmptyMsg'),
  magnetForm: document.getElementById('magnetForm'),
  magnetInput: document.getElementById('magnetInput'),
  torrentDropZone: document.getElementById('torrentDropZone'),
  torrentFileInput: document.getElementById('torrentFileInput'),
  torrentErr: document.getElementById('torrentErr'),
  dashTorrentList: document.getElementById('dashTorrentList'),
  dashTorrentEmpty: document.getElementById('dashTorrentEmpty'),
  dashSnifferToggle: document.getElementById('dashSnifferToggle'),
  storeNotice: document.getElementById('storeNotice'),
  refreshMediaBtn: document.getElementById('refreshMediaBtn'),
  dashMediaList: document.getElementById('dashMediaList'),
  dashMediaEmpty: document.getElementById('dashMediaEmpty'),
  dLang: document.getElementById('dLang'),
  dIntercept: document.getElementById('dIntercept'),
  dShelf: document.getElementById('dShelf'),
  dSniffer: document.getElementById('dSniffer'),
  dConnChips: document.getElementById('dConnChips'),
  dStopSeeding: document.getElementById('dStopSeeding'),
  dUploadLimit: document.getElementById('dUploadLimit')
};

async function sendBg(msg) {
  return callApi(ext.runtime, 'sendMessage', msg);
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

function switchTab(tabName) {
  state.activeTab = tabName;
  for (const btn of document.querySelectorAll('.nav-btn')) {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.id !== `tab-${tabName}`;
  }
  if (tabName === 'media') {
    refreshMediaAcrossTabs();
  }
}

function buildDownloadCard(item) {
  const pct = item.totalBytes > 0
    ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100))
    : (item.status === 'completed' ? 100 : 0);

  const el = document.createElement('div');
  el.className = 'dl-item';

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
  const connText = item.connections > 1 ? ` · ${item.connections} conns` : '';
  const errText = item.error ? ` · ${item.error}` : '';
  infoSpan.textContent = `${sizeText} · ${rateText}${connText}${errText}`;

  const actions = document.createElement('div');
  actions.className = 'dl-actions';
  if (item.status === 'downloading') {
    actions.appendChild(makeBtn('⏸', t('pause', 'Pause'), () => sendBg({ type: 'PAUSE_DOWNLOAD', id: item.id }).then(refreshState)));
  } else if (item.status === 'paused' && item.type === 'http') {
    actions.appendChild(makeBtn('▶', t('resume', 'Resume'), () => sendBg({ type: 'RESUME_DOWNLOAD', id: item.id }).then(refreshState)));
  }
  if (item.status === 'downloading' || item.status === 'paused') {
    actions.appendChild(makeBtn('✕', t('cancel', 'Cancel'), () => sendBg({ type: 'CANCEL_DOWNLOAD', id: item.id }).then(refreshState), true));
  } else {
    actions.appendChild(makeBtn('✕', t('remove', 'Remove'), () => sendBg({ type: 'REMOVE_DOWNLOAD', id: item.id }).then(refreshState), true));
  }

  meta.append(infoSpan, actions);
  el.append(top, track, meta);
  return el;
}

function makeBtn(label, title, onClick, danger = false) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `mini-btn${danger ? ' danger' : ''}`;
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function renderLists() {
  const all = state.downloads || [];
  const filtered = all.filter((d) => {
    if (state.filter === 'active') return d.status === 'downloading' || d.status === 'paused' || d.status === 'assembling';
    if (state.filter === 'completed') return d.status === 'completed';
    return true;
  });

  els.dashCountLabel.textContent = String(filtered.length);
  els.dashDownloadsList.replaceChildren();
  els.dashEmptyMsg.hidden = filtered.length > 0;
  for (const item of filtered) {
    els.dashDownloadsList.appendChild(buildDownloadCard(item));
  }

  const torrents = all.filter((d) => d.type === 'torrent');
  els.dashTorrentList.replaceChildren();
  els.dashTorrentEmpty.hidden = torrents.length > 0;
  for (const tItem of torrents) {
    els.dashTorrentList.appendChild(buildDownloadCard(tItem));
  }
}

async function refreshMediaAcrossTabs() {
  const enabled = Boolean(state.settings?.isMediaSnifferEnabled);
  els.dashSnifferToggle.checked = enabled;
  els.storeNotice.hidden = state.targetStore !== 'chrome';
  els.dashMediaList.replaceChildren();

  if (!enabled) {
    els.dashMediaEmpty.hidden = false;
    return;
  }

  const tabs = await callApi(ext.tabs, 'query', {}).catch(() => []);
  const allMedia = [];
  for (const tab of tabs) {
    if (!tab?.id || !tab.url?.startsWith('http')) continue;
    const res = await sendBg({ type: 'GET_TAB_MEDIA', tabId: tab.id, tabUrl: tab.url }).catch(() => null);
    for (const m of res?.items || []) {
      allMedia.push({ ...m, tabTitle: tab.title || tab.url, tabUrl: tab.url });
    }
  }

  els.dashMediaEmpty.hidden = allMedia.length > 0;
  for (const media of allMedia) {
    const row = document.createElement('div');
    row.className = 'dl-item';

    const top = document.createElement('div');
    top.className = 'dl-top';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'dl-name';
    nameSpan.title = media.url || '';
    nameSpan.textContent = media.label || '';

    const badge = document.createElement('span');
    badge.className = 'dl-badge';
    badge.textContent = (media.kind || '').toUpperCase();
    top.append(nameSpan, badge);

    const meta = document.createElement('div');
    meta.className = 'dl-meta';

    const tabSpan = document.createElement('span');
    tabSpan.textContent = media.tabTitle || '';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn-primary';
    dlBtn.type = 'button';
    dlBtn.style.padding = '5px 10px';
    dlBtn.style.fontSize = '11.5px';
    dlBtn.textContent = t('download', 'Download');
    dlBtn.addEventListener('click', async () => {
      await sendBg({
        type: 'DOWNLOAD_MEDIA',
        url: media.url,
        kind: media.kind,
        filename: media.label,
        tabUrl: media.tabUrl
      });
      await refreshState();
      switchTab('downloads');
    });

    meta.append(tabSpan, dlBtn);
    row.append(top, meta);
    els.dashMediaList.appendChild(row);
  }
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  els.dashTosCard.hidden = Boolean(s.tosAccepted);
  els.dLang.value = s.language || 'auto';
  els.dIntercept.checked = Boolean(s.isInterceptionEnabled);
  els.dShelf.checked = Boolean(s.disableNativeShelf);
  els.dSniffer.checked = Boolean(s.isMediaSnifferEnabled);
  els.dashSnifferToggle.checked = Boolean(s.isMediaSnifferEnabled);
  els.dStopSeeding.checked = Boolean(s.torrentStopSeedingOnComplete);
  els.dUploadLimit.value = String(s.torrentMaxUploadKbps ?? 10);

  for (const btn of els.dConnChips.querySelectorAll('button')) {
    btn.classList.toggle('on', Number(btn.dataset.conn) === Number(s.maxConnections));
  }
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
    if (state.activeTab === 'media') {
      await refreshMediaAcrossTabs();
    }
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
  renderSettings();
  renderLists();
}

async function handleTorrentFile(file) {
  if (!file) return;
  els.torrentErr.hidden = true;
  const buf = await file.arrayBuffer();
  const res = await sendBg({ type: 'ADD_TORRENT_FILE', bytes: Array.from(new Uint8Array(buf)) });
  if (!res?.ok) {
    els.torrentErr.textContent = res?.error || 'Invalid .torrent file';
    els.torrentErr.hidden = false;
    return;
  }
  await refreshState();
}

// ===== Event Bindings =====

els.dashVerPill.textContent = `v${EXTENSION_VERSION}`;

for (const btn of document.querySelectorAll('.nav-btn')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}

els.dashAcceptTosBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: 'ACCEPT_TOS' });
  if (res?.ok) {
    state.settings = res.settings;
    renderSettings();
  }
});

els.dashAddForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.dashAddErr.hidden = true;
  const url = els.dashUrlInput.value.trim();
  if (!url) return;
  const res = await sendBg({ type: 'ADD_DOWNLOAD', url });
  if (!res?.ok) {
    els.dashAddErr.textContent = res?.error || 'Failed to add download';
    els.dashAddErr.hidden = false;
    return;
  }
  els.dashUrlInput.value = '';
  await refreshState();
});

els.magnetForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.torrentErr.hidden = true;
  const url = els.magnetInput.value.trim();
  if (!url) return;
  const res = await sendBg({ type: 'ADD_DOWNLOAD', url });
  if (!res?.ok) {
    els.torrentErr.textContent = res?.error || 'Invalid magnet link';
    els.torrentErr.hidden = false;
    return;
  }
  els.magnetInput.value = '';
  await refreshState();
});

els.torrentFileInput.addEventListener('change', (e) => handleTorrentFile(e.target.files?.[0]));
els.torrentDropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.torrentDropZone.classList.add('dragover');
});
els.torrentDropZone.addEventListener('dragleave', () => els.torrentDropZone.classList.remove('dragover'));
els.torrentDropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.torrentDropZone.classList.remove('dragover');
  handleTorrentFile(e.dataTransfer?.files?.[0]);
});

els.filterChips.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  for (const b of els.filterChips.querySelectorAll('button')) {
    b.classList.toggle('on', b === btn);
  }
  renderLists();
});

els.dashClearBtn.addEventListener('click', async () => {
  await sendBg({ type: 'CLEAR_COMPLETED' });
  await refreshState();
});

els.dashSnifferToggle.addEventListener('change', (e) => updateSetting({ isMediaSnifferEnabled: e.target.checked }));
els.refreshMediaBtn.addEventListener('click', refreshMediaAcrossTabs);
els.dLang.addEventListener('change', (e) => updateSetting({ language: e.target.value }));
els.dIntercept.addEventListener('change', (e) => updateSetting({ isInterceptionEnabled: e.target.checked }));
els.dShelf.addEventListener('change', (e) => updateSetting({ disableNativeShelf: e.target.checked }));
els.dSniffer.addEventListener('change', (e) => updateSetting({ isMediaSnifferEnabled: e.target.checked }));
els.dStopSeeding.addEventListener('change', (e) => updateSetting({ torrentStopSeedingOnComplete: e.target.checked }));
els.dUploadLimit.addEventListener('change', (e) => updateSetting({ torrentMaxUploadKbps: Number(e.target.value) }));
els.dConnChips.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-conn]');
  if (!btn) return;
  updateSetting({ maxConnections: Number(btn.dataset.conn) });
});

ext?.runtime?.onMessage?.addListener((msg) => {
  if (msg?.type === 'DOWNLOAD_UPDATED' && msg.item) {
    const idx = state.downloads.findIndex((d) => d.id === msg.item.id);
    if (idx >= 0) state.downloads[idx] = msg.item;
    else state.downloads.unshift(msg.item);
    renderLists();
  }
});

// Handle magnet protocol_handler invocation: dashboard.html?magnet=magnet:...
(async () => {
  await refreshState();
  const params = new URLSearchParams(location.search);
  const magnetParam = params.get('magnet');
  if (magnetParam && magnetParam.startsWith('magnet:')) {
    switchTab('torrent');
    els.magnetInput.value = magnetParam;
    const res = await sendBg({ type: 'ADD_DOWNLOAD', url: magnetParam });
    if (res?.ok) {
      els.magnetInput.value = '';
      await refreshState();
    }
  }
})();
