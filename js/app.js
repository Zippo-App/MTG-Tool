import {
  db,
  getSettings,
  setSetting,
  requestPersistentStorage,
  exportDatabaseJSON,
  importDatabaseJSON,
  shouldShowBackupReminder
} from './db.js';
import { mountScanner, stopCamera } from './scanner.js';
import { renderCollectionView } from './collection.js';
import { renderDecksView } from './decks.js';
import { renderTournamentsView } from './tournament.js';

const views = {
  home: document.querySelector('#view-home'),
  scan: document.querySelector('#view-scan'),
  collection: document.querySelector('#view-collection'),
  decks: document.querySelector('#view-decks'),
  tournaments: document.querySelector('#view-tournaments'),
  quiz: document.querySelector('#view-quiz'),
  settings: document.querySelector('#view-settings')
};

const navStack = ['home'];
let suppressPopState = false;

function showToast(message) {
  const el = document.querySelector('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

function closeCardModalIfOpen() {
  const modal = document.querySelector('#card-modal');
  const body = document.querySelector('#card-modal-body');
  if (modal && !modal.classList.contains('hidden')) {
    modal.classList.add('hidden');
    if (body) body.innerHTML = '';
    return true;
  }
  return false;
}

async function applyRoute(route, options = {}) {
  const target = views[route] ? route : 'home';
  if (target !== 'scan') stopCamera();

  Object.entries(views).forEach(([key, el]) => {
    el?.classList.toggle('active', key === target);
  });

  if (window.location.hash !== `#${target}`) {
    suppressPopState = true;
    history.pushState({ route: target }, '', `#${target}`);
    queueMicrotask(() => { suppressPopState = false; });
  }

  try {
    if (target === 'scan') {
      await mountScanner(document.querySelector('#scanner-mount'), {
        openManual: Boolean(options.manual),
        showToast,
        onSaved: (dest) => {
          if (dest === 'collection' || dest === 'wishlist') navigate('collection');
        }
      });
    } else if (target === 'collection') {
      await renderCollectionView(document.querySelector('#collection-mount'), { showToast });
    } else if (target === 'decks') {
      await renderDecksView(document.querySelector('#decks-mount'), { showToast });
    } else if (target === 'tournaments') {
      await renderTournamentsView(document.querySelector('#tournaments-mount'), { showToast });
    } else if (target === 'settings') {
      await syncSettingsUI();
    }
  } catch (err) {
    console.error('Errore vista', target, err);
    showToast('Errore nel caricamento sezione');
  }
}

async function navigate(route, options = {}) {
  const target = views[route] ? route : 'home';
  const current = navStack[navStack.length - 1] || 'home';
  if (target !== current) {
    navStack.push(target);
  }
  await applyRoute(target, options);
}

async function goBackOneStep() {
  if (closeCardModalIfOpen()) return;
  if (navStack.length > 1) {
    navStack.pop();
    const prev = navStack[navStack.length - 1] || 'home';
    await applyRoute(prev);
  } else {
    await applyRoute('home');
  }
}

function bindEdgeSwipeBack() {
  let startX = 0;
  let startY = 0;
  let tracking = false;

  document.addEventListener('touchstart', (e) => {
    const t = e.touches?.[0];
    if (!t || t.clientX > 28) {
      tracking = false;
      return;
    }
    startX = t.clientX;
    startY = t.clientY;
    tracking = true;
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - startX;
    const dy = Math.abs(t.clientY - startY);
    if (dx > 75 && dy < 55) {
      goBackOneStep();
    }
  }, { passive: true });
}

async function triggerJsonDownload() {
  const json = await exportDatabaseJSON();
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `mtg_toolkit_backup_${dateStr}.json`;
  a.click();
  URL.revokeObjectURL(url);
  document.querySelector('#backup-banner')?.classList.add('hidden');
  showToast('Backup JSON esportato');
}

async function syncSettingsUI() {
  const settings = await getSettings();
  document.documentElement.setAttribute('data-theme', settings.darkTheme ? 'dark' : 'light');

  const darkEl = document.querySelector('#setting-dark-theme');
  const camEl = document.querySelector('#setting-camera-consent');
  const remEl = document.querySelector('#setting-backup-reminder');
  const langEl = document.querySelector('#setting-default-lang');

  if (darkEl) darkEl.checked = Boolean(settings.darkTheme);
  if (camEl) camEl.checked = Boolean(settings.cameraConsent);
  if (remEl) remEl.checked = Boolean(settings.backupReminder);
  if (langEl) langEl.value = settings.defaultLang || 'auto';

  const [colCount, wishCount, deckCount] = await Promise.all([
    db.collection.count(),
    db.wishlist.count(),
    db.decks.count()
  ]);
  const statsEl = document.querySelector('#db-stats');
  if (statsEl) {
    statsEl.textContent = `Dati locali: ${colCount} carte in collezione, ${wishCount} in wishlist, ${deckCount} mazzi.`;
  }
}

function bindEvents() {
  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.route));
  });
  document.querySelectorAll('[data-nav="back"]').forEach((btn) => {
    btn.addEventListener('click', () => goBackOneStep());
  });

  document.querySelector('#open-settings-btn')?.addEventListener('click', () => navigate('settings'));
  document.querySelector('#fab-scan-btn')?.addEventListener('click', () => navigate('scan'));
  document.querySelector('#fab-collection-scan-btn')?.addEventListener('click', () => navigate('scan'));

  document.querySelector('#setting-dark-theme')?.addEventListener('change', async (e) => {
    await setSetting('darkTheme', e.target.checked);
    document.documentElement.setAttribute('data-theme', e.target.checked ? 'dark' : 'light');
  });
  document.querySelector('#setting-camera-consent')?.addEventListener('change', async (e) => {
    await setSetting('cameraConsent', e.target.checked);
    showToast(e.target.checked ? 'Consenso fotocamera salvato' : 'Consenso fotocamera disattivato');
  });
  document.querySelector('#setting-backup-reminder')?.addEventListener('change', async (e) => {
    await setSetting('backupReminder', e.target.checked);
    if (!e.target.checked) document.querySelector('#backup-banner')?.classList.add('hidden');
  });
  document.querySelector('#setting-default-lang')?.addEventListener('change', async (e) => {
    await setSetting('defaultLang', e.target.value);
    showToast('Lingua scan predefinita aggiornata');
  });

  document.querySelector('#export-json-btn')?.addEventListener('click', triggerJsonDownload);
  document.querySelector('#banner-export-btn')?.addEventListener('click', triggerJsonDownload);
  document.querySelector('#banner-dismiss-btn')?.addEventListener('click', () => {
    document.querySelector('#backup-banner')?.classList.add('hidden');
  });

  document.querySelector('#import-json-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await importDatabaseJSON(text);
      await syncSettingsUI();
      showToast('Backup ripristinato con successo');
    } catch {
      showToast('Errore: file JSON non valido');
    }
    e.target.value = '';
  });

  window.addEventListener('popstate', () => {
    if (suppressPopState) return;
    if (closeCardModalIfOpen()) return;
    if (navStack.length > 1) {
      navStack.pop();
      applyRoute(navStack[navStack.length - 1] || 'home');
    } else {
      const hashRoute = window.location.hash.replace('#', '') || 'home';
      applyRoute(hashRoute);
    }
  });

  bindEdgeSwipeBack();
}

async function init() {
  bindEvents();
  const initialHash = window.location.hash.replace('#', '');
  if (initialHash && views[initialHash] && initialHash !== 'home') {
    navStack.push(initialHash);
    await applyRoute(initialHash);
  } else {
    await applyRoute('home');
  }

  try {
    await requestPersistentStorage();
    await syncSettingsUI();
    if (await shouldShowBackupReminder()) {
      document.querySelector('#backup-banner')?.classList.remove('hidden');
    }
  } catch (err) {
    console.warn('Init secondaria:', err);
  }
}

init();
