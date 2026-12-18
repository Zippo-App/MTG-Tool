const DexieLib = window.Dexie;
export const db = new DexieLib('MTGToolkitCleanDB');

db.version(1).stores({
  collection: '++id, scryfall_id, name, set_code, collector_number, lang, foil, condition, rarity, folder_id, dup_key, updated_at',
  wishlist: '++id, scryfall_id, name, set_code, collector_number, lang, foil, condition, rarity, added_at',
  folders: '++id, name, created_at',
  decks: '++id, name, format, updated_at',
  deckCards: '++id, deck_id, zone, name, scryfall_id, qty',
  tournaments: '++id, name, format, status, created_at',
  settings: 'key'
});

const DEFAULT_SETTINGS = {
  darkTheme: true,
  cameraConsent: false,
  backupReminder: true,
  defaultLang: 'auto',
  lastBackupAt: null,
  lastCardAddedAt: null
};

export async function getSettings() {
  try {
    const rows = await db.settings.toArray();
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return { ...DEFAULT_SETTINGS, ...map };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function setSetting(key, value) {
  await db.settings.put({ key, value });
}

export async function markCardAddedToCollection() {
  await setSetting('lastCardAddedAt', Date.now());
}

export async function requestPersistentStorage() {
  if (navigator.storage?.persist) {
    try { return await navigator.storage.persist(); } catch { return false; }
  }
  return false;
}

export function buildDupKey(card) {
  return [
    card.scryfall_id || '',
    (card.lang || 'en').toLowerCase(),
    card.foil ? '1' : '0',
    (card.condition || 'NM').toUpperCase()
  ].join('|');
}

export async function exportDatabaseJSON() {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    collection: await db.collection.toArray(),
    wishlist: await db.wishlist.toArray(),
    folders: await db.folders.toArray(),
    decks: await db.decks.toArray(),
    deckCards: await db.deckCards.toArray(),
    tournaments: await db.tournaments.toArray(),
    settings: await db.settings.toArray()
  };
  await setSetting('lastBackupAt', Date.now());
  return JSON.stringify(payload, null, 2);
}

export async function importDatabaseJSON(jsonText) {
  const data = JSON.parse(jsonText);
  if (!data || typeof data !== 'object') throw new Error('File JSON non valido');

  await db.transaction(
    'rw', db.collection, db.wishlist, db.folders, db.decks, db.deckCards, db.tournaments, db.settings,
    async () => {
      const tables = [
        ['collection', db.collection],
        ['wishlist', db.wishlist],
        ['folders', db.folders],
        ['decks', db.decks],
        ['deckCards', db.deckCards],
        ['tournaments', db.tournaments],
        ['settings', db.settings]
      ];
      for (const [key, table] of tables) {
        if (Array.isArray(data[key])) {
          await table.clear();
          if (data[key].length) await table.bulkAdd(data[key]);
        }
      }
    }
  );
  await setSetting('lastBackupAt', Date.now());
}

export async function shouldShowBackupReminder() {
  const settings = await getSettings();
  if (!settings.backupReminder) return false;
  const count = await db.collection.count();
  if (count === 0) return false;

  const anchor = settings.lastCardAddedAt || settings.lastBackupAt;
  if (!anchor) return false;

  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  if (Date.now() - anchor < sevenDaysMs) return false;
  if (settings.lastBackupAt && settings.lastBackupAt >= anchor) return false;
  return true;
}
