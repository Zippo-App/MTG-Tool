import { db, getSettings, setSetting, buildDupKey, markCardAddedToCollection } from './db.js';
import {
  fetchCardBySetNumber,
  searchCardByName,
  autocompleteCardName,
  normalizeScryfallCard,
  computeCardmarketPrice
} from './api.js';
import {
  loadValidSetCodes,
  computeDHashFromSource,
  computeDHashFromImageUrl,
  LocalArtIndex,
  isTitleConsistentWithCard,
  estimateSharpness
} from './scanner-engine.js';

let mediaStream = null;
let scanSessionId = 0;
let scanLoopActive = false;
let ocrBusy = false;
let ocrWorker = null;
let ocrLangKey = '';
let currentRawScryfall = null;

const artIndex = new LocalArtIndex();

function buildOcrLangs(defaultLang) {
  const base = ['eng', 'ita'];
  if (defaultLang && defaultLang !== 'auto') {
    const map = { en: 'eng', it: 'ita', de: 'deu', fr: 'fra', es: 'spa', ja: 'jpn' };
    const mapped = map[defaultLang];
    if (mapped && !base.includes(mapped)) base.push(mapped);
  }
  return base.join('+');
}

async function getOcrWorker(defaultLang = 'auto') {
  const langKey = buildOcrLangs(defaultLang);
  if (!window.Tesseract) return null;

  if (ocrWorker && ocrLangKey !== langKey) {
    try { await ocrWorker.terminate(); } catch {}
    ocrWorker = null;
  }

  if (!ocrWorker) {
    ocrWorker = await window.Tesseract.createWorker(langKey);
    await ocrWorker.setParameters({
      tessedit_pageseg_mode: '7',
      preserve_interword_spaces: '1'
    });
    ocrLangKey = langKey;
  }
  return ocrWorker;
}

export function registerArtHashes(records = []) {
  for (const r of records) {
    if (r?.scryfall_id && r?.dhash_hex) {
      artIndex.upsert(r.scryfall_id, r.dhash_hex);
    }
  }
}

export function stopCamera() {
  scanSessionId += 1;
  scanLoopActive = false;
  ocrBusy = false;
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
}

export async function mountScanner(container, { onSaved, showToast, openManual = false }) {
  stopCamera();
  const settings = await getSettings();

  try {
    const existing = await db.collection.toArray();
    registerArtHashes(existing);
  } catch {}

  if (openManual) {
    renderCardEditor(container, {
      scryfall_id: '', name: '', mana_cost: '', colors: 'C', set_code: '',
      collector_number: '', rarity: 'common',
      lang: settings.defaultLang === 'auto' ? 'it' : settings.defaultLang,
      foil: false, condition: 'NM', image_url: '', price_eur: 0
    }, { onSaved, showToast, settings });
    return;
  }

  container.innerHTML = `
    <div class="scanner-box">
      <video id="scan-video" class="scanner-video" autoplay playsinline muted></video>
      <div class="scanner-guide">
        <div class="guide-zone">Titolo (auto lingua)</div>
        <div class="guide-zone" style="width: 74%;">SET • N° (basso a sx)</div>
      </div>
    </div>
    <div id="scan-confirm-banner" style="display:none; margin:8px 0; padding:10px; border-radius:12px; background:var(--surface); border:1px solid var(--accent); align-items:center; justify-content:space-between; gap:8px;">
      <span id="scan-confirm-text" style="font-size:0.84rem;"></span>
      <div style="display:flex; gap:6px; flex-shrink:0;">
        <button id="scan-confirm-yes" class="btn-chip" style="background:var(--accent); color:var(--accent-ink);" type="button">Apri</button>
        <button id="scan-confirm-no" class="btn-chip" type="button">Riprova</button>
      </div>
    </div>
    <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-top:10px;">
      <button id="toggle-scan-btn" class="btn-chip" type="button">Pausa</button>
      <button id="torch-btn" class="btn-chip" type="button" disabled>Torcia</button>
      <button id="manual-mode-btn" class="btn-chip" type="button">Manuale</button>
      <button id="snap-now-btn" class="btn-chip" type="button">Forza scan</button>
      <label class="btn-chip" style="cursor:pointer; margin:0;">
        Foto
        <input id="gallery-file-input" type="file" accept="image/*" capture="environment" style="display:none;" />
      </label>
    </div>
    <div class="scanner-controls">
      <input id="quick-search-input" class="input-text" type="text" placeholder="Ricerca rapida nome..." list="scan-suggestions" />
      <button id="quick-search-btn" class="btn-chip" type="button">Cerca</button>
      <datalist id="scan-suggestions"></datalist>
    </div>
    <p id="scan-status" class="scan-status">Avvio fotocamera per scansione automatica...</p>
  `;

  const video = container.querySelector('#scan-video');
  const statusEl = container.querySelector('#scan-status');
  const quickInput = container.querySelector('#quick-search-input');
  const datalist = container.querySelector('#scan-suggestions');
  const snapBtn = container.querySelector('#snap-now-btn');
  const fileInput = container.querySelector('#gallery-file-input');
  const toggleBtn = container.querySelector('#toggle-scan-btn');
  const torchBtn = container.querySelector('#torch-btn');
  const bannerEl = container.querySelector('#scan-confirm-banner');
  const bannerTextEl = container.querySelector('#scan-confirm-text');
  const confirmYesBtn = container.querySelector('#scan-confirm-yes');
  const confirmNoBtn = container.querySelector('#scan-confirm-no');

  container.querySelector('#manual-mode-btn').addEventListener('click', () => {
    stopCamera();
    renderCardEditor(container, {
      scryfall_id: '', name: '', mana_cost: '', colors: 'C', set_code: '',
      collector_number: '', rarity: 'common',
      lang: settings.defaultLang === 'auto' ? 'it' : settings.defaultLang,
      foil: false, condition: 'NM', image_url: '', price_eur: 0
    }, { onSaved, showToast, settings });
  });

  const scannerState = { paused: false, forceOnce: false, pendingCard: null };

  function showConfirmation(card, reason) {
    scannerState.pendingCard = card;
    scannerState.paused = true;
    toggleBtn.textContent = 'Riprendi';
    bannerTextEl.textContent = `${card.name} (${String(card.set_code || '').toUpperCase()} #${card.collector_number} • ${String(card.lang || '').toUpperCase()}) — ${reason}`;
    bannerEl.style.display = 'flex';
  }

  function hideConfirmation() {
    scannerState.pendingCard = null;
    bannerEl.style.display = 'none';
  }

  confirmYesBtn.addEventListener('click', () => {
    const card = scannerState.pendingCard;
    hideConfirmation();
    if (card) lockAndOpenEditor(container, card, { onSaved, showToast, settings });
  });

  confirmNoBtn.addEventListener('click', () => {
    hideConfirmation();
    scannerState.paused = false;
    toggleBtn.textContent = 'Pausa';
    statusEl.textContent = 'Ripresa scansione automatica...';
  });

  let debounceTimer = null;
  quickInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      const q = quickInput.value.trim();
      if (q.length < 2) return;
      const list = await autocompleteCardName(q);
      datalist.innerHTML = list.slice(0, 8).map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
    }, 180);
  });

  container.querySelector('#quick-search-btn').addEventListener('click', async () => {
    const q = quickInput.value.trim();
    if (!q) return;
    statusEl.textContent = 'Ricerca su Scryfall...';
    const raw = await searchCardByName(q, settings.defaultLang);
    if (!raw) {
      statusEl.textContent = 'Carta non trovata.';
      return;
    }
    lockAndOpenEditor(container, raw, { onSaved, showToast, settings });
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    await recognizeStaticImageFile(file, statusEl, container, { onSaved, showToast, settings }, showConfirmation);
  });

  const sessionId = scanSessionId;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        focusMode: { ideal: 'continuous' }
      },
      audio: false
    });
    if (!settings.cameraConsent) {
      await setSetting('cameraConsent', true);
    }
    video.srcObject = mediaStream;
    await video.play();

    const track = mediaStream.getVideoTracks()[0];
    const caps = track?.getCapabilities?.() || {};
    let torchOn = false;
    if (caps.torch) {
      torchBtn.disabled = false;
      torchBtn.addEventListener('click', async () => {
        torchOn = !torchOn;
        try {
          await track.applyConstraints({ advanced: [{ torch: torchOn }] });
          torchBtn.textContent = torchOn ? 'Torcia ON' : 'Torcia';
        } catch {
          torchBtn.disabled = true;
        }
      });
    }

    scanLoopActive = true;
    toggleBtn.addEventListener('click', () => {
      hideConfirmation();
      scannerState.paused = !scannerState.paused;
      toggleBtn.textContent = scannerState.paused ? 'Riprendi' : 'Pausa';
      statusEl.textContent = scannerState.paused ? 'Scansione in pausa.' : 'Scansione automatica attiva...';
    });

    snapBtn.addEventListener('click', () => {
      hideConfirmation();
      scannerState.forceOnce = true;
      scannerState.paused = false;
      toggleBtn.textContent = 'Pausa';
      statusEl.textContent = 'Forzatura lettura fotogramma...';
    });

    runAutoScanLoop(video, statusEl, container, { onSaved, showToast, settings }, sessionId, scannerState, showConfirmation);
  } catch {
    statusEl.textContent = 'Fotocamera non accessibile: usa Foto, ricerca rapida o Manuale.';
  }
}

function getCoverSourceRect(video, swSrc, shSrc) {
  const rect = video.getBoundingClientRect();
  if (!rect.width || !rect.height) return { sx: 0, sy: 0, sw: swSrc, sh: shSrc };
  const viewRatio = rect.width / rect.height;
  const srcRatio = swSrc / shSrc;
  if (srcRatio > viewRatio) {
    const sw = Math.floor(shSrc * viewRatio);
    return { sx: Math.floor((swSrc - sw) / 2), sy: 0, sw, sh: shSrc };
  }
  const sh = Math.floor(swSrc / viewRatio);
  return { sx: 0, sy: Math.floor((shSrc - sh) / 2), sw: swSrc, sh };
}

function drawPreprocessedCrop(source, baseRect, canvas, rx, ry, rw, rh, { contrast = 155, invert = false } = {}) {
  const sx = Math.max(0, Math.floor(baseRect.sx + baseRect.sw * rx));
  const sy = Math.max(0, Math.floor(baseRect.sy + baseRect.sh * ry));
  const sw = Math.max(1, Math.min(baseRect.sx + baseRect.sw - sx, Math.floor(baseRect.sw * rw)));
  const sh = Math.max(1, Math.min(baseRect.sy + baseRect.sh - sy, Math.floor(baseRect.sh * rh)));

  const targetW = Math.min(1280, Math.max(480, sw));
  canvas.width = targetW;
  canvas.height = Math.max(64, Math.floor((targetW / sw) * sh));

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx
