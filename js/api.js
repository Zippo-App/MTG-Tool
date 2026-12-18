import { scryfallFetchJson } from './scanner-engine.js';

const SCRYFALL_BASE = 'https://api.scryfall.com';

export const CONDITION_MULTIPLIERS = {
  MT: 1.15, NM: 1.0, EX: 0.85, GD: 0.7, LP: 0.55, PL: 0.4, PO: 0.25
};

export function extractCardImage(card) {
  if (card?.image_uris?.normal) return card.image_uris.normal;
  if (card?.card_faces?.[0]?.image_uris?.normal) return card.card_faces[0].image_uris.normal;
  return '';
}

export function computeCardmarketPrice(card, { foil = false, condition = 'NM' } = {}) {
  const raw = foil
    ? parseFloat(card?.prices?.eur_foil || card?.prices?.eur || '0')
    : parseFloat(card?.prices?.eur || card?.prices?.eur_foil || '0');
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Number((raw * (CONDITION_MULTIPLIERS[condition] ?? 1.0)).toFixed(2));
}

export async function fetchCardBySetNumber(setCode, collectorNumber, lang = 'auto') {
  const s = encodeURIComponent(String(setCode || '').trim().toLowerCase());
  const n = encodeURIComponent(String(collectorNumber || '').trim());
  const pref = lang && lang !== 'auto' ? [lang.toLowerCase(), 'it', 'en'] : ['it', 'en'];

  for (const l of [...new Set(pref)]) {
    try {
      const card = await scryfallFetchJson(`${SCRYFALL_BASE}/cards/${s}/${n}/${encodeURIComponent(l)}`);
      if (card?.id) return card;
    } catch {}
  }
  return scryfallFetchJson(`${SCRYFALL_BASE}/cards/${s}/${n}`);
}

export async function searchCardByName(name, lang = 'auto') {
  const qName = String(name || '').trim();
  if (!qName) return null;

  const langs = lang && lang !== 'auto' ? [lang.toLowerCase(), 'it', 'en'] : ['it', 'en'];
  const queries = [];
  for (const l of [...new Set(langs)]) {
    queries.push(`!"${qName}" lang:${l}`);
    queries.push(`"${qName}" lang:${l}`);
  }
  queries.push(`!"${qName}"`, `"${qName}"`);

  for (const q of queries) {
    try {
      const data = await scryfallFetchJson(
        `${SCRYFALL_BASE}/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released`
      );
      if (data?.data?.length) return data.data[0];
    } catch {}
  }

  try {
    return await scryfallFetchJson(`${SCRYFALL_BASE}/cards/named?fuzzy=${encodeURIComponent(qName)}`);
  } catch {
    return null;
  }
}

export async function autocompleteCardName(query) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  try {
    const data = await scryfallFetchJson(`${SCRYFALL_BASE}/cards/autocomplete?q=${encodeURIComponent(q)}`);
    return data?.data || [];
  } catch {
    return [];
  }
}

export function normalizeScryfallCard(raw, overrides = {}) {
  const foil = overrides.foil ?? false;
  const condition = overrides.condition || 'NM';
  const lang = overrides.lang || raw.lang || 'en';
  const colors = raw.colors?.length
    ? raw.colors.join('')
    : (raw.color_identity?.length ? raw.color_identity.join('') : 'C');

  return {
    scryfall_id: raw.id,
    oracle_id: raw.oracle_id,
    name: raw.printed_name || raw.name,
    english_name: raw.name,
    mana_cost: raw.mana_cost || raw.card_faces?.[0]?.mana_cost || '',
    colors,
    set_code: (raw.set || '').toLowerCase(),
    set_name: raw.set_name || '',
    collector_number: String(raw.collector_number || ''),
    rarity: raw.rarity || 'common',
    lang,
    foil,
    condition,
    image_url: extractCardImage(raw),
    price_eur: computeCardmarketPrice(raw, { foil, condition })
  };
}
