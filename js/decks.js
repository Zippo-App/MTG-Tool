import { db } from './db.js';
import { searchCardByName } from './api.js';

export async function renderDecksView(container, { showToast }) {
  let activeDeckId = null;
  let activeZone = 'main';

  async function drawList() {
    const decks = await db.decks.toArray();
    const deckCards = await db.deckCards.toArray();

    container.innerHTML = `
      <div class="modal-box">
        <div class="form-grid">
          <div class="field-group">
            <label for="deck-name">Nome mazzo</label>
            <input id="deck-name" class="input-text" type="text" placeholder="Es. Mono Red Burn" />
          </div>
          <div class="field-group">
            <label for="deck-format">Formato</label>
            <select id="deck-format" class="input-select">
              <option value="Commander">Commander</option>
              <option value="Standard">Standard</option>
              <option value="Modern">Modern</option>
              <option value="Pauper">Pauper</option>
              <option value="Casual">Casual</option>
            </select>
          </div>
        </div>
        <button id="create-deck-btn" class="btn-primary" type="button">Crea Mazzo</button>
      </div>
      <div class="cards-list">
        ${decks.length ? decks.map((d) => {
          const total = deckCards.filter((dc) => dc.deck_id === d.id && dc.zone === 'main').reduce((s, x) => s + x.qty, 0);
          return `
            <div class="card-row" data-deck-id="${d.id}">
              <div class="card-row-info">
                <div class="card-row-title">${escapeHtml(d.name)}</div>
                <div class="card-row-sub">${escapeHtml(d.format)} • ${total} carte main</div>
              </div>
              <span class="home-row-arrow">›</span>
            </div>
          `;
        }).join('') : '<p class="muted">Nessun mazzo salvato.</p>'}
      </div>
    `;

    container.querySelector('#create-deck-btn').addEventListener('click', async () => {
      const name = container.querySelector('#deck-name').value.trim();
      const format = container.querySelector('#deck-format').value;
      if (!name) return;
      const id = await db.decks.add({ name, format, created_at: Date.now() });
      activeDeckId = id;
      await drawDetail();
      showToast('Mazzo creato');
    });

    container.querySelectorAll('[data-deck-id]').forEach((row) => {
      row.addEventListener('click', async () => {
        activeDeckId = Number(row.dataset.deckId);
        activeZone = 'main';
        await drawDetail();
      });
    });
  }

  async function drawDetail() {
    const deck = await db.decks.get(activeDeckId);
    if (!deck) return drawList();

    const [cards, collection] = await Promise.all([
      db.deckCards.where('deck_id').equals(deck.id).toArray(),
      db.collection.toArray()
    ]);

    const ownedMap = new Map();
    for (const c of collection) {
      const key = (c.name || '').toLowerCase();
      ownedMap.set(key, (ownedMap.get(key) || 0) + 1);
    }

    const zoneCards = cards.filter((c) => c.zone === activeZone);
    const totalZone = zoneCards.reduce((s, x) => s + x.qty, 0);

    container.innerHTML = `
      <div class="match-row" style="margin-bottom:10px;">
        <button id="back-decks-btn" class="btn-chip" type="button">← Mazzi</button>
        <strong>${escapeHtml(deck.name)} (${escapeHtml(deck.format)})</strong>
        <button id="delete-deck-btn" class="btn-chip" type="button">Elimina</button>
      </div>
      <div class="deck-zones">
        ${[['main','Main'],['side','Side'],['maybe','Maybe']].map(([z, lbl]) => `
          <button class="tab-btn ${activeZone === z ? 'active' : ''}" data-zone="${z}" type="button">${lbl}</button>
        `).join('')}
      </div>
      <p class="muted" style="margin-bottom:8px;">Totale ${activeZone}: ${totalZone} carte</p>
      <div class="search-toolbar">
        <input id="add-deck-card-name" class="input-text" type="text" placeholder="Aggiungi carta per nome..." />
        <button id="add-deck-card-btn" class="btn-chip" type="button">Aggiungi</button>
      </div>
      <div class="deck-cards-grid">
        ${zoneCards.map((dc) => {
          const owned = ownedMap.get((dc.name || '').toLowerCase()) || 0;
          const unowned = owned < dc.qty;
          return `
            <div class="deck-card-item ${unowned ? 'unowned' : ''}">
              <img src="${escapeHtml(dc.image_url)}" alt="${escapeHtml(dc.name)}" loading="lazy" />
              <div class="deck-card-footer">
                <span>${dc.qty}× (${owned} col)</span>
                <div class="qty-controls">
                  <button class="qty-btn" data-dec="${dc.id}" type="button">−</button>
                  <button class="qty-btn" data-inc="${dc.id}" type="button">+</button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      <div class="modal-box" style="margin-top:14px;">
        <label class="chip-label">Importa / Esporta lista testuale</label>
        <textarea id="deck-io-text" class="textarea-box" placeholder="4 Lightning Bolt\n2 Counterspell"></textarea>
        <div class="editor-actions">
          <button id="export-deck-btn" class="btn-secondary" type="button">Esporta zona</button>
          <button id="import-deck-btn" class="btn-primary" type="button">Importa in zona</button>
        </div>
      </div>
    `;

    container.querySelector('#back-decks-btn').addEventListener('click', drawList);
    container.querySelector('#delete-deck-btn').addEventListener('click', async () => {
      await db.deckCards.where('deck_id').equals(deck.id).delete();
      await db.decks.delete(deck.id);
      activeDeckId = null;
      await drawList();
      showToast('Mazzo eliminato');
    });

    container.querySelectorAll('[data-zone]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        activeZone = btn.dataset.zone;
        await drawDetail();
      });
    });

    container.querySelector('#add-deck-card-btn').addEventListener('click', async () => {
      const name = container.querySelector('#add-deck-card-name').value.trim();
      if (!name) return;
      const raw = await searchCardByName(name, 'en');
      const cardName = raw?.name || name;
      const imgUrl = raw?.image_uris?.normal || raw?.card_faces?.[0]?.image_uris?.normal || '';
      const existing = cards.find((c) => c.zone === activeZone && c.name.toLowerCase() === cardName.toLowerCase());
      if (existing) await db.deckCards.update(existing.id, { qty: existing.qty + 1 });
      else await db.deckCards.add({ deck_id: deck.id, zone: activeZone, name: cardName, qty: 1, image_url: imgUrl });
      await drawDetail();
      showToast(`Aggiunta ${cardName}`);
    });

    container.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.dataset.inc);
      const item = await db.deckCards.get(id);
      if (item) await db.deckCards.update(id, { qty: item.qty + 1 });
      await drawDetail();
    }));

    container.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.dataset.dec);
      const item = await db.deckCards.get(id);
      if (!item) return;
      if (item.qty <= 1) await db.deckCards.delete(id);
      else await db.deckCards.update(id, { qty: item.qty - 1 });
      await drawDetail();
    }));

    container.querySelector('#export-deck-btn').addEventListener('click', () => {
      container.querySelector('#deck-io-text').value = zoneCards.map((c) => `${c.qty} ${c.name}`).join('\n');
      showToast('Lista esportata');
    });

    container.querySelector('#import-deck-btn').addEventListener('click', async () => {
      const lines = container.querySelector('#deck-io-text').value.split('\n').map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        const m = line.match(/^(\d+)\s+(.+)$/);
        const qty = m ? Number(m[1]) : 1;
        const name = (m ? m[2] : line).trim();
        const raw = await searchCardByName(name, 'en');
        const imgUrl = raw?.image_uris?.normal || raw?.card_faces?.[0]?.image_uris?.normal || '';
        await db.deckCards.add({ deck_id: deck.id, zone: activeZone, name: raw?.name || name, qty, image_url: imgUrl });
      }
      await drawDetail();
      showToast('Lista importata');
    });
  }

  await drawList();
}

function escapeHtml(str) {
  return String(str ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}
