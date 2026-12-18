const SCRYFALL_MIN_GAP_MS = 320;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let lastScryfallCall = 0;
let scryfallCooldownUntil = 0;
let scryfallQueue = Promise.resolve();
let validSetCodes = null;

const memCache = new Map();

function enqueueScryfall(fn) {
  const run = scryfallQueue.then(async () => {
    const now = Date.now();
    if (now < scryfallCooldownUntil) {
      await new Promise((r) => setTimeout(r, scryfallCooldownUntil - now));
    }
    const wait = Math.max(0, lastScryfallCall + SCRYFALL_MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastScryfallCall = Date.now();
    return fn();
  });
  scryfallQueue = run.catch(() => {});
  return run;
}

export async function scryfallFetchJson(url, { signal } = {}) {
  const cached = memCache.get(url);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.value;
  }

  return enqueueScryfall(async () => {
    const res = await fetch(url, {
      signal,
      headers: { Accept: 'application/json;q=0.9,*/*;q=0.8' }
    });
    if (res.status === 429) {
      scryfallCooldownUntil = Date.now() + 20_000;
      throw new Error('SCRYFALL_429');
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`SCRYFALL_${res.status}`);
    const data = await res.json();
    memCache.set(url, { ts: Date.now(), value: data });
    return data;
  });
}

export async function loadValidSetCodes() {
  if (validSetCodes) return validSetCodes;
  try {
    const data = await scryfallFetchJson('https://api.scryfall.com/sets');
    if (Array.isArray(data?.data)) {
      validSetCodes = new Set(
        data.data.map((s) => String(s.code || '').toLowerCase()).filter(Boolean)
      );
    }
  } catch {
    validSetCodes = null;
  }
  return validSetCodes;
}

export function computeDHashFromSource(source, cropRect = null) {
  const w = 9;
  const h = 8;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });

  if (cropRect) {
    ctx.drawImage(source, cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh, 0, 0, w, h);
  } else {
    ctx.drawImage(source, 0, 0, w, h);
  }

  const { data } = ctx.getImageData(0, 0, w, h);
  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i1 = (y * w + x) * 4;
      const i2 = (y * w + x + 1) * 4;
      const g1 = 0.299 * data[i1] + 0.587 * data[i1 + 1] + 0.114 * data[i1 + 2];
      const g2 = 0.299 * data[i2] + 0.587 * data[i2 + 1] + 0.114 * data[i2 + 2];
      if (g1 > g2) hash |= 1n << bit;
      bit += 1n;
    }
  }
  return hash;
}

export function dHashToHex(hash) {
  return hash.toString(16).padStart(16, '0');
}

export async function computeDHashFromImageUrl(url) {
  if (!url) return '';
  try {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = url;
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = rej;
    });
    const h = computeDHashFromSource(img, {
      sx: Math.floor(img.naturalWidth * 0.08),
      sy: Math.floor(img.naturalHeight * 0.14),
      sw: Math.floor(img.naturalWidth * 0.84),
      sh: Math.floor(img.naturalHeight * 0.44)
    });
    return dHashToHex(h);
  } catch {
    return '';
  }
}

export function hammingDistance64(a, b) {
  let x = a ^ b;
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

export class LocalArtIndex {
  constructor() {
    this.entries = [];
  }

  upsert(id, dhashHex) {
    if (!id || !dhashHex) return;
    try {
      const hash = BigInt(dhashHex.startsWith('0x') ? dhashHex : '0x' + dhashHex);
      const idx = this.entries.findIndex((e) => e.id === id);
      if (idx >= 0) this.entries[idx].hash = hash;
      else this.entries.push({ id, hash });
    } catch {}
  }

  bestMatch(queryHash, maxDist = 11) {
    let best = null;
    for (const e of this.entries) {
      const dist = hammingDistance64(queryHash, e.hash);
      if (dist <= maxDist && (!best || dist < best.dist)) {
        best = { id: e.id, dist };
      }
    }
    return best;
  }
}

export function normalizeCompareText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isTitleConsistentWithCard(ocrTitle, card) {
  const q = normalizeCompareText(ocrTitle);
  if (q.length < 4) return true;
  const candidates = [
    card?.name,
    card?.printed_name,
    card?.card_faces?.[0]?.name,
    card?.card_faces?.[0]?.printed_name
  ]
    .map(normalizeCompareText)
    .filter(Boolean);
  if (!candidates.length) return true;

  const qTokens = q.split(' ').filter((t) => t.length >= 3);
  if (!qTokens.length) return true;

  return candidates.some((c) => {
    if (c.includes(q) || q.includes(c)) return true;
    const hits = qTokens.filter((t) => c.includes(t)).length;
    return hits / qTokens.length >= 0.5;
  });
}

export function estimateSharpness(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let sum = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y += 2) {
    for (let x = 1; x < width - 1; x += 2) {
      const i = (y * width + x) * 4;
      const center = data[i];
      const gx = Math.abs(data[i + 4] - data[i - 4]);
      const gy = Math.abs(data[i + width * 4] - data[i - width * 4]);
      sum += (gx + gy) * 0.5 - center * 0.02;
      count += 1;
    }
  }
  return count ? sum / count : 0;
}
