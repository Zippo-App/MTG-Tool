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
    try {
      await ocrWorker.terminate();
    } catch (err) {
      // ignora chiusura worker
    }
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
  } catch (err) {
    // ignora errori di lettura iniziale
  }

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
        } catch (err) {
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
  } catch (err) {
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
  ctx.filter = `grayscale(100%) contrast(${contrast}%) brightness(108%)`;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  if (invert) {
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = 255 - d[i];
      d[i + 1] = 255 - d[i + 1];
      d[i + 2] = 255 - d[i + 2];
    }
    ctx.putImageData(img, 0, 0);
  }
}

function parseSetAndCollector(rawText) {
  const cleaned = String(rawText || '')
    .replace(/[|]/g, ' ')
    .replace(/[★☆✦✧]/g, 's')
    .replace(/\s+/g, ' ')
    .trim();
  const m = cleaned.match(/\b([A-Za-z0-9]{2,5})\b[\s•·/:\-]*0*([0-9]{1,4}[A-Za-z★s]?)\b/);
  if (!m) return null;
  const setCode = m[1].toLowerCase();
  const collector = m[2].replace(/s$/i, '★').toLowerCase();
  if (['the', 'and', 'for', 'ill', 'del', 'con', 'per', 'mtg', 'en', 'it'].includes(setCode)) return null;
  return { setCode, collector };
}

function extractTitleCandidate(rawText) {
  const lines = String(rawText || '')
    .split('\n')
    .map((l) =>
      l
        .replace(/[^A-Za-zÀ-ÖØ-öø-ÿ0-9\s'’,-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((l) => l.length >= 3 && !/^\d+$/.test(l));
  return lines[0] || '';
}

function lockAndOpenEditor(container, rawCard, ctx) {
  stopCamera();
  currentRawScryfall = rawCard;
  renderCardEditor(container, normalizeScryfallCard(rawCard, { lang: rawCard.lang || 'en' }), ctx);
}

async function evaluateFrame(source, baseRect, worker, validSets, defaultLang, votes, force, tick, statusEl) {
  const bottomCanvas = document.createElement('canvas');
  const topCanvas = document.createElement('canvas');

  const wideBottom = tick % 2 === 0;
  const invertPass = tick % 4 === 0;

  drawPreprocessedCrop(
    source, baseRect, bottomCanvas,
    wideBottom ? 0.05 : 0.08,
    wideBottom ? 0.78 : 0.82,
    wideBottom ? 0.90 : 0.65,
    wideBottom ? 0.18 : 0.14,
    { contrast: force ? 175 : 155, invert: invertPass }
  );

  if (!force && estimateSharpness(bottomCanvas) < 6) {
    statusEl.textContent = 'Inquadra la carta ferma nel mirino...';
    return null;
  }

  const bottomRes = await worker.recognize(bottomCanvas);
  const parsed = parseSetAndCollector(bottomRes?.data?.text || '');

  drawPreprocessedCrop(source, baseRect, topCanvas, 0.10, 0.08, 0.80, 0.13, {
    contrast: force ? 170 : 150,
    invert: invertPass
  });
  const topRes = await worker.recognize(topCanvas);
  const titleLine = extractTitleCandidate(topRes?.data?.text || '');

  if (parsed && (!validSets || validSets.has(parsed.setCode))) {
    statusEl.textContent = `Aggancio ${parsed.setCode.toUpperCase()} #${parsed.collector}...`;
    const card = await fetchCardBySetNumber(parsed.setCode, parsed.collector, defaultLang);
    if (card?.id) {
      const consistent = isTitleConsistentWithCard(titleLine, card);
      return {
        card,
        confidence: consistent ? 'high' : 'medium',
        reason: consistent ? 'codice + titolo ok' : `verifica titolo "${titleLine}"`
      };
    }
  }

  if (titleLine) {
    statusEl.textContent = `Titolo: "${titleLine}"`;
    let card = await searchCardByName(titleLine, defaultLang);
    if (!card?.id && titleLine.length >= 4) {
      const suggestions = await autocompleteCardName(titleLine);
      if (suggestions?.[0]) card = await searchCardByName(suggestions[0], defaultLang);
    }
    if (card?.id) {
      const key = card.oracle_id || card.id;
      const now = Date.now();
      for (const [k, v] of votes.entries()) {
        if (now - v.lastTs > 5000) votes.delete(k);
      }
      const prev = votes.get(key) || { count: 0, lastTs: now, card };
      prev.count += force ? 2 : 1;
      prev.lastTs = now;
      prev.card = card;
      votes.set(key, prev);

      if (prev.count >= 2 || force) {
        return { card: prev.card, confidence: 'high', reason: 'lock titolo' };
      }
    }
  }

  const artHash = computeDHashFromSource(source, {
    sx: Math.floor(baseRect.sx + baseRect.sw * 0.10),
    sy: Math.floor(baseRect.sy + baseRect.sh * 0.22),
    sw: Math.floor(baseRect.sw * 0.80),
    sh: Math.floor(baseRect.sh * 0.44)
  });
  const match = artIndex.bestMatch(artHash, 10);
  if (match) {
    const localCard = await db.collection.where('scryfall_id').equals(match.id).first();
    if (localCard) {
      return {
        card: {
          id: localCard.scryfall_id,
          name: localCard.name,
          mana_cost: localCard.mana_cost,
          colors: localCard.colors ? localCard.colors.split('') : [],
          set: localCard.set_code,
          collector_number: localCard.collector_number,
          rarity: localCard.rarity,
          lang: localCard.lang,
          image_uris: { normal: localCard.image_url }
        },
        confidence: 'medium',
        reason: `match art dHash (${match.dist})`
      };
    }
  }
  return null;
}

async function recognizeStaticImageFile(file, statusEl, container, ctx, showConfirmation) {
  const worker = await getOcrWorker(ctx.settings.defaultLang);
  if (!worker) {
    statusEl.textContent = 'OCR non disponibile.';
    return;
  }
  const validSets = await loadValidSetCodes();
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
    statusEl.textContent = 'Analisi foto...';
    const baseRect = { sx: 0, sy: 0, sw: img.naturalWidth, sh: img.naturalHeight };
    const result = await evaluateFrame(
      img, baseRect, worker, validSets, ctx.settings.defaultLang, new Map(), true, 1, statusEl
    );
    if (!result?.card) {
      statusEl.textContent = 'Carta non riconosciuta dalla foto.';
      return;
    }
    if (result.confidence === 'high') lockAndOpenEditor(container, result.card, ctx);
    else showConfirmation(result.card, result.reason);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function runAutoScanLoop(video, statusEl, container, ctx, sessionId, scannerState, showConfirmation) {
  const worker = await getOcrWorker(ctx.settings.defaultLang);
  if (!worker) {
    statusEl.textContent = 'OCR non disponibile: usa Foto, ricerca rapida o Manuale.';
    return;
  }
  const validSets = await loadValidSetCodes();
  const votes = new Map();
  let tick = 0;

  while (scanLoopActive && sessionId === scanSessionId) {
    const force = scannerState.forceOnce;
    scannerState.forceOnce = false;
    await new Promise((r) => setTimeout(r, force ? 40 : 280));
    if (!scanLoopActive || sessionId !== scanSessionId) return;
    if (scannerState.paused || ocrBusy || video.readyState < 2) continue;

    ocrBusy = true;
    tick += 1;
    try {
      const baseRect = getCoverSourceRect(video, video.videoWidth, video.videoHeight);
      const result = await evaluateFrame(
        video, baseRect, worker, validSets, ctx.settings.defaultLang, votes, force, tick, statusEl
      );
      if (!scanLoopActive || sessionId !== scanSessionId) return;
      if (result?.card) {
        if (result.confidence === 'high') {
          lockAndOpenEditor(container, result.card, ctx);
          return;
        }
        showConfirmation(result.card, result.reason);
        return;
      }
    } catch (err) {
      // ignora errori transitori sul frame
    } finally {
      ocrBusy = false;
    }
  }
}

export async function renderCardDetailModal(container, copies, { showToast, onClose, onChanged }) {
  const list = Array.isArray(copies) && copies.length ? copies : [];
  let selectedIdx = 0;

  const folders = await db.folders.toArray();
  const folderMap = new Map(folders.map((f) => [f.id, f.name]));

  function drawReadOnly() {
    const item = list[selectedIdx] || list[0];
    if (!item) return;

    const selectorHtml = list.length > 1
      ? `<div class="field-group full" style="margin-bottom:10px;">
           <label for="detail-copy-select">Copia singola (${list.length} copie)</label>
           <select id="detail-copy-select" class="input-select">
             ${list.map((c, idx) => `<option value="${idx}" ${idx === selectedIdx ? 'selected' : ''}>Copia #${idx + 1} · ${escapeHtml(c.condition || 'NM')}${c.foil ? ' · Foil' : ''} · ${escapeHtml(folderMap.get(c.folder_id) || 'Nessuna cartella')}</option>`).join('')}
           </select>
         </div>`
      : '';

    container.innerHTML = `
      <div class="card-editor">
        <div class="editor-preview">
          <img src="${escapeHtml(item.image_url)}" alt="${escapeHtml(item.name)}" />
          <div>
            <strong>${escapeHtml(item.name)}</strong>
            <p class="muted">${escapeHtml((item.set_code || '').toUpperCase())} #${escapeHtml(item.collector_number)} • ${escapeHtml((item.lang || '').toUpperCase())}</p>
            <p style="margin:6px 0 0; font-weight:700; color:var(--accent);">€ ${Number(item.price_eur || 0).toFixed(2)} (Cardmarket)</p>
          </div>
        </div>
        ${selectorHtml}
        <div class="detail-grid">
          <div class="detail-item"><small>Mana</small><strong>${escapeHtml(item.mana_cost || '—')}</strong></div>
          <div class="detail-item"><small>Colori</small><strong>${escapeHtml(item.colors || 'C')}</strong></div>
          <div class="detail-item"><small>Rarità</small><strong>${escapeHtml((item.rarity || '').toUpperCase())}</strong></div>
          <div class="detail-item"><small>Condizione</small><strong>${escapeHtml(item.condition || 'NM')}${item.foil ? ' · FOIL' : ''}</strong></div>
          <div class="detail-item" style="grid-column:1 / -1;"><small>Cartella</small><strong>${escapeHtml(folderMap.get(item.folder_id) || 'Nessuna cartella')}</strong></div>
        </div>
        <div class="editor-actions">
          <button id="detail-edit-btn" class="btn-primary" type="button">Modifica</button>
          <button id="detail-close-btn" class="btn-secondary" type="button">Chiudi</button>
        </div>
      </div>
    `;

    container.querySelector('#detail-copy-select')?.addEventListener('change', (e) => {
      selectedIdx = Number(e.target.value) || 0;
      drawReadOnly();
    });

    container.querySelector('#detail-edit-btn').addEventListener('click', () => {
      renderCardEditor(container, item, {
        existingRecord: item,
        showToast,
        onSaved: () => {
          if (onChanged) onChanged();
        }
      });
    });

    container.querySelector('#detail-close-btn').addEventListener('click', () => {
      if (onClose) onClose();
    });
  }

  drawReadOnly();
}

export async function renderCardEditor(container, cardData, { onSaved, showToast, existingRecord = null, settings = null }) {
  const folders = await db.folders.toArray();
  const activeLang = cardData.lang || (settings?.defaultLang && settings.defaultLang !== 'auto' ? settings.defaultLang : 'en');

  container.innerHTML = `
    <div class="card-editor">
      <div class="editor-preview">
        <img id="ed-img" src="${escapeHtml(cardData.image_url)}" alt="Anteprima carta" />
        <div>
          <strong id="ed-preview-title">${escapeHtml(cardData.name || 'Nuova carta')}</strong>
          <p id="ed-preview-meta" class="muted">${escapeHtml((cardData.set_code || '').toUpperCase())} #${escapeHtml(cardData.collector_number)} • ${escapeHtml(activeLang.toUpperCase())}</p>
          <p id="ed-preview-price" style="margin:6px 0 0; font-weight:700; color:var(--accent);">€ ${Number(cardData.price_eur || 0).toFixed(2)} (Cardmarket)</p>
        </div>
      </div>

      <div class="form-grid">
        <div class="field-group full">
          <label for="ed-name">Nome carta</label>
          <input id="ed-name" class="input-text" type="text" value="${escapeHtml(cardData.name)}" />
        </div>
        <div class="field-group">
          <label for="ed-mana">Costo Mana</label>
          <input id="ed-mana" class="input-text" type="text" value="${escapeHtml(cardData.mana_cost)}" />
        </div>
        <div class="field-group">
          <label for="ed-colors">Colori (WUBRGC)</label>
          <input id="ed-colors" class="input-text" type="text" value="${escapeHtml(cardData.colors)}" />
        </div>
        <div class="field-group">
          <label for="ed-set">Espansione</label>
          <input id="ed-set" class="input-text" type="text" value="${escapeHtml(cardData.set_code)}" />
        </div>
        <div class="field-group">
          <label for="ed-number">Numero</label>
          <input id="ed-number" class="input-text" type="text" value="${escapeHtml(cardData.collector_number)}" />
        </div>
        <div class="field-group">
          <label for="ed-rarity">Rarità</label>
          <select id="ed-rarity" class="input-select">
            ${['common', 'uncommon', 'rare', 'mythic', 'special']
              .map((r) => `<option value="${r}" ${cardData.rarity === r ? 'selected' : ''}>${r.toUpperCase()}</option>`).join('')}
          </select>
        </div>
        <div class="field-group">
          <label for="ed-lang">Lingua</label>
          <select id="ed-lang" class="input-select">
            ${[['it','IT'],['en','EN'],['de','DE'],['fr','FR'],['es','ES'],['ja','JA']]
              .map(([code, lbl]) => `<option value="${code}" ${activeLang === code ? 'selected' : ''}>${lbl}</option>`).join('')}
          </select>
        </div>
        <div class="field-group">
          <label for="ed-condition">Condizione</label>
          <select id="ed-condition" class="input-select">
            ${['MT','NM','EX','GD','LP','PL','PO']
              .map((c) => `<option value="${c}" ${cardData.condition === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
        <div class="field-group">
          <label for="ed-price">Prezzo Cardmarket (€)</label>
          <input id="ed-price" class="input-text" type="number" step="0.01" min="0" value="${Number(cardData.price_eur || 0).toFixed(2)}" />
        </div>
        <div class="field-group full">
          <div class="inline-toggle-row">
            <span><strong>Foil</strong></span>
            <label class="ios-switch">
              <input id="ed-foil" type="checkbox" ${cardData.foil ? 'checked' : ''} />
              <span class="ios-slider"></span>
            </label>
          </div>
        </div>
        <div class="field-group full">
          <label for="ed-folder">Cartella</label>
          <select id="ed-folder" class="input-select">
            <option value="">Nessuna cartella</option>
            ${folders.map((f) => `<option value="${f.id}" ${String(cardData.folder_id || '') === String(f.id) ? 'selected' : ''}>${escapeHtml(f.name)}</option>`).join('')}
          </select>
        </div>
      </div>

      ${existingRecord ? `
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button id="update-card-btn" class="btn-primary" type="button">Salva modifiche</button>
          <button id="delete-card-btn" class="btn-danger" type="button">Elimina copia</button>
        </div>
      ` : `
        <div class="editor-actions">
          <button id="save-collection-btn" class="btn-primary" type="button">+ Collezione</button>
          <button id="save-wishlist-btn" class="btn-secondary" type="button">+ Wishlist</button>
        </div>
      `}
    </div>
  `;

  const state = { ...cardData };
  const el = (sel) => container.querySelector(sel);

  function syncPreview() {
    el('#ed-preview-title').textContent = el('#ed-name').value || 'Carta';
    el('#ed-preview-meta').textContent = `${el('#ed-set').value.toUpperCase()} #${el('#ed-number').value} • ${el('#ed-lang').value.toUpperCase()} • ${el('#ed-condition').value}${el('#ed-foil').checked ? ' • FOIL' : ''}`;
    el('#ed-preview-price').textContent = `€ ${Number(el('#ed-price').value || 0).toFixed(2)} (Cardmarket)`;
    if (state.image_url) el('#ed-img').src = state.image_url;
  }

  async function refreshPrinting() {
    const s = el('#ed-set').value.trim();
    const n = el('#ed-number').value.trim();
    const l = el('#ed-lang').value;
    if (!s || !n) return;
    try {
      const raw = await fetchCardBySetNumber(s, n, l);
      if (raw?.id) {
        currentRawScryfall = raw;
        const norm = normalizeScryfallCard(raw, {
          lang: l, foil: el('#ed-foil').checked, condition: el('#ed-condition').value
        });
        state.scryfall_id = norm.scryfall_id;
        state.image_url = norm.image_url;
        el('#ed-name').value = norm.name;
        el('#ed-mana').value = norm.mana_cost;
        el('#ed-colors').value = norm.colors;
        el('#ed-rarity').value = norm.rarity;
        el('#ed-price').value = norm.price_eur.toFixed(2);
        syncPreview();
      }
    } catch (err) {
      // ignora errore aggiornamento stampa
    }
  }

  ['#ed-set', '#ed-number', '#ed-lang'].forEach((s) => el(s).addEventListener('change', refreshPrinting));
  ['#ed-foil', '#ed-condition'].forEach((s) => el(s).addEventListener('change', () => {
    if (currentRawScryfall) {
      el('#ed-price').value = computeCardmarketPrice(currentRawScryfall, {
        foil: el('#ed-foil').checked,
        condition: el('#ed-condition').value
      }).toFixed(2);
    }
    syncPreview();
  }));
  ['#ed-name', '#ed-price'].forEach((s) => el(s).addEventListener('input', syncPreview));

  async function buildRecord() {
    const dhashHex = state.dhash_hex || (state.image_url ? await computeDHashFromImageUrl(state.image_url) : '');
    const rec = {
      scryfall_id: state.scryfall_id || `manual_${el('#ed-name').value.trim().toLowerCase()}_${el('#ed-set').value.trim().toLowerCase()}_${el('#ed-number').value.trim()}`,
      name: el('#ed-name').value.trim() || 'Senza nome',
      mana_cost: el('#ed-mana').value.trim(),
      colors: el('#ed-colors').value.trim().toUpperCase() || 'C',
      set_code: el('#ed-set').value.trim().toLowerCase(),
      collector_number: el('#ed-number').value.trim(),
      rarity: el('#ed-rarity').value,
      lang: el('#ed-lang').value,
      foil: el('#ed-foil').checked,
      condition: el('#ed-condition').value,
      image_url: state.image_url || '',
      dhash_hex: dhashHex,
      price_eur: parseFloat(el('#ed-price').value) || 0,
      folder_id: el('#ed-folder').value ? Number(el('#ed-folder').value) : null,
      updated_at: Date.now()
    };
    rec.dup_key = buildDupKey(rec);
    return rec;
  }

  if (existingRecord) {
    el('#update-card-btn').addEventListener('click', async () => {
      const rec = await buildRecord();
      await db.collection.update(existingRecord.id, rec);
      artIndex.upsert(rec.scryfall_id, rec.dhash_hex);
      showToast('Copia aggiornata');
      if (onSaved) onSaved('updated');
    });
    el('#delete-card-btn').addEventListener('click', async () => {
      await db.collection.delete(existingRecord.id);
      showToast('Copia eliminata');
      if (onSaved) onSaved('deleted');
    });
  } else {
    el('#save-collection-btn').addEventListener('click', async () => {
      const rec = await buildRecord();
      await db.collection.add(rec);
      artIndex.upsert(rec.scryfall_id, rec.dhash_hex);
      await markCardAddedToCollection();
      showToast('Aggiunta alla collezione');
      if (onSaved) onSaved('collection');
    });
    el('#save-wishlist-btn').addEventListener('click', async () => {
      const rec = await buildRecord();
      delete rec.dup_key;
      delete rec.folder_id;
      rec.added_at = Date.now();
      await db.wishlist.add(rec);
      showToast('Aggiunta alla wishlist');
      if (onSaved) onSaved('wishlist');
    });
  }
}

function escapeHtml(str) {
  return String(str ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
