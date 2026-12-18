import { db, buildDupKey, markCardAddedToCollection } from './db.js';
import { renderCardDetailModal } from './scanner.js';

const COLOR_FILTERS = ['W', 'U', 'B', 'R', 'G', 'C'];
const RARITY_FILTERS = ['common', 'uncommon', 'rare', 'mythic', 'special'];

function groupCollectionCopies(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = r.dup_key || buildDupKey(r);
    const existing = map.get(key);
    if (existing) {
      existing.copies.push(r);
      existing.count += 1;
    } else {
      map.set(key, {
        key,
        representative: r,
        copies: [r],
        count: 1
      });
    }
  }
  return Array.from(map.values());
}

export async function renderCollectionView(container, { showToast }) {
  const state = {
    tab: 'collection',
    viewMode: 'list',
    search: '',
    colors: new Set(),
    rarities: new Set(),
    folderId: '',
    sortBy: 'name',
    filtersOpen: false
  };

  container.innerHTML = `
    <div id="col-summary" class="col-summary"></div>
    <div class="col-tabs">
      <button class="tab-btn active" data-tab="collection" type="button">Collezione</button>
      <button class="tab-btn" data-tab="wishlist" type="button">Wishlist</button>
      <button class="tab-btn" data-tab="folders" type="button">Cartelle</button>
    </div>
    <div class="search-toolbar">
      <input id="col-search" class="input-text" type="text" placeholder="Cerca nome, set, n°..." />
      <button id="col-filter-toggle" class="btn-chip" type="button">Filtri</button>
      <button id="col-view-toggle" class="btn-chip" type="button">Griglia</button>
    </div>
    <div id="col-filters" class="filter-panel hidden">
      <div class="chip-row" id="color-chips">
        <span class="chip-label">Colori</span>
        ${COLOR_FILTERS.map((c) => `<button class="filter-chip" data-color="${c}" type="button">${c}</button>`).join('')}
      </div>
      <div class="chip-row" id="rarity-chips">
        <span class="chip-label">Rarità</span>
        ${RARITY_FILTERS.map((r) => `<button class="filter-chip" data-rarity="${r}" type="button">${r}</button>`).join('')}
      </div>
      <div class="field-group">
        <label for="col-folder-filter">Cartella</label>
        <select id="col-folder-filter" class="input-select"></select>
      </div>
      <div class="field-group">
        <label for="col-sort">Ordina per</label>
        <select id="col-sort" class="input-select">
          <option value="name">Nome (A-Z)</option>
          <option value="price-desc">Prezzo (€ decrescente)</option>
          <option value="price-asc">Prezzo (€ crescente)</option>
          <option value="set">Espansione</option>
        </select>
      </div>
    </div>
    <div id="col-content"></div>
  `;

  const modal = document.querySelector('#card-modal');
  const modalBody = document.querySelector('#card-modal-body');

  function closeModal() {
    modal?.classList.add('hidden');
    if (modalBody) modalBody.innerHTML = '';
  }

  if (modal && !modal.dataset.boundBackdrop) {
    modal.dataset.boundBackdrop = '1';
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
  }

  async function openCopiesDetailModal(copies) {
    if (!modal || !modalBody) return;
    modal.classList.remove('hidden');
    await renderCardDetailModal(modalBody, copies, {
      showToast,
      onClose: closeModal,
      onChanged: async () => {
        closeModal();
        await renderSummary();
        await renderContent();
      }
    });
  }

  async function renderSummary() {
    const [allCol, allWish] = await Promise.all([db.collection.toArray(), db.wishlist.toArray()]);
    const totalCopies = allCol.length;
    const uniqueCards = groupCollectionCopies(allCol).length;
    const totalValue = allCol.reduce((acc, r) => acc + (Number(r.price_eur) || 0), 0);

    const sumEl = container.querySelector('#col-summary');
    if (sumEl) {
      sumEl.innerHTML = `
        <div><strong>${totalCopies}</strong><span>Copie totali</span></div>
        <div><strong>${uniqueCards}</strong><span>Carte uniche</span></div>
        <div><strong>€ ${totalValue.toFixed(2)}</strong><span>Valore stimato (${allWish.length} wish)</span></div>
      `;
    }
  }

  async function refreshFolderSelect() {
    const folders = await db.folders.toArray();
    const sel = container.querySelector('#col-folder-filter');
    if (!sel) return;
    sel.innerHTML = `<option value="">Tutte le cartelle</option>` +
      folders.map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('');
    sel.value = state.folderId;
  }

  function matchesFilters(row) {
    const q = state.search.trim().toLowerCase();
    if (q) {
      const hay = `${row.name || ''} ${row.set_code || ''} ${row.collector_number || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.colors.size > 0) {
      const rowColors = String(row.colors || 'C').split('');
      const ok = Array.from(state.colors).some((c) => rowColors.includes(c));
      if (!ok) return false;
    }
    if (state.rarities.size > 0 && !state.rarities.has(row.rarity)) return false;
    if (state.folderId && String(row.folder_id || '') !== String(state.folderId)) return false;
    return true;
  }

  function sortRows(rows) {
    const copy = [...rows];
    if (state.sortBy === 'price-desc') return copy.sort((a, b) => (b.price_eur || 0) - (a.price_eur || 0));
    if (state.sortBy === 'price-asc') return copy.sort((a, b) => (a.price_eur || 0) - (b.price_eur || 0));
    if (state.sortBy === 'set') return copy.sort((a, b) => String(a.set_code || '').localeCompare(String(b.set_code || '')));
    return copy.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }

  async function renderContent() {
    const content = container.querySelector('#col-content');

    if (state.tab === 'folders') {
      const [folders, allCol] = await Promise.all([db.folders.toArray(), db.collection.toArray()]);
      content.innerHTML = `
        <div class="search-toolbar">
          <input id="new-folder-name" class="input-text" type="text" placeholder="Nuova cartella (es. Binder Trade)..." />
          <button id="create-folder-btn" class="btn-chip" type="button">Crea</button>
        </div>
        <div class="cards-list">
          ${folders.length ? folders.map((f) => {
            const count = allCol.filter((c) => c.folder_id === f.id).length;
            return `
              <div class="card-row" data-folder-id="${f.id}">
                <div class="card-row-info">
                  <div class="card-row-title">${escapeHtml(f.name)}</div>
                  <div class="card-row-sub">${count} carte assegnate</div>
                </div>
                <button class="btn-chip del-folder-btn" data-del-folder="${f.id}" type="button">Elimina</button>
              </div>
            `;
          }).join('') : '<p class="muted">Nessuna cartella creata.</p>'}
        </div>
      `;

      content.querySelector('#create-folder-btn')?.addEventListener('click', async () => {
        const input = content.querySelector('#new-folder-name');
        const name = input.value.trim();
        if (!name) return;
        await db.folders.add({ name, created_at: Date.now() });
        input.value = '';
        await refreshFolderSelect();
        await renderContent();
        showToast('Cartella creata');
      });

      content.querySelectorAll('.del-folder-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const fid = Number(btn.dataset.delFolder);
          const cardsInFolder = await db.collection.where('folder_id').equals(fid).toArray();
          for (const c of cardsInFolder) {
            await db.collection.update(c.id, { folder_id: null });
          }
          await db.folders.delete(fid);
          if (state.folderId === String(fid)) state.folderId = '';
          await refreshFolderSelect();
          await renderContent();
          showToast('Cartella eliminata');
        });
      });

      content.querySelectorAll('.card-row[data-folder-id]').forEach((row) => {
        row.addEventListener('click', async () => {
          state.folderId = row.dataset.folderId;
          state.tab = 'collection';
          container.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'collection'));
          container.querySelector('#col-folder-filter').value = state.folderId;
          await renderContent();
        });
      });
      return;
    }

    if (state.tab === 'wishlist') {
      const rows = sortRows((await db.wishlist.toArray()).filter(matchesFilters));
      if (!rows.length) {
        content.innerHTML = '<p class="muted">Nessuna carta in wishlist.</p>';
        return;
      }
      content.innerHTML = `
        <div class="${state.viewMode === 'grid' ? 'cards-grid' : 'cards-list'}">
          ${rows.map((r) => state.viewMode === 'grid' ? `
            <div class="card-tile" data-wish-id="${r.id}">
              <img src="${escapeHtml(r.image_url)}" alt="${escapeHtml(r.name)}" loading="lazy" />
              <div class="card-tile-name">${escapeHtml(r.name)}</div>
            </div>
          ` : `
            <div class="card-row" data-wish-id="${r.id}">
              <img src="${escapeHtml(r.image_url)}" alt="${escapeHtml(r.name)}" loading="lazy" />
              <div class="card-row-info">
                <div class="card-row-title">${escapeHtml(r.name)}</div>
                <div class="card-row-sub">${escapeHtml((r.set_code || '').toUpperCase())} #${escapeHtml(r.collector_number)} • ${escapeHtml((r.lang || '').toUpperCase())}</div>
              </div>
              <div class="card-row-price">€ ${Number(r.price_eur || 0).toFixed(2)}</div>
            </div>
          `).join('')}
        </div>
      `;

      content.querySelectorAll('[data-wish-id]').forEach((el) => {
        el.addEventListener('click', async () => {
          const item = await db.wishlist.get(Number(el.dataset.wishId));
          if (!item) return;
          if (!modal || !modalBody) return;
          modal.classList.remove('hidden');
          modalBody.innerHTML = `
            <div class="card-editor">
              <div class="editor-preview">
                <img src="${escapeHtml(item.image_url)}" alt="${escapeHtml(item.name)}" />
                <div>
                  <strong>${escapeHtml(item.name)}</strong>
                  <p class="muted">${escapeHtml((item.set_code || '').toUpperCase())} #${escapeHtml(item.collector_number)} • € ${Number(item.price_eur || 0).toFixed(2)}</p>
                </div>
              </div>
              <button id="move-to-col-btn" class="btn-primary" type="button">Sposta in Collezione</button>
              <button id="del-wish-btn" class="btn-danger" type="button">Rimuovi da Wishlist</button>
              <button id="close-wish-btn" class="btn-secondary" type="button">Chiudi</button>
            </div>
          `;
          modalBody.querySelector('#move-to-col-btn').addEventListener('click', async () => {
            const copy = { ...item };
            delete copy.id;
            delete copy.added_at;
            copy.folder_id = null;
            copy.updated_at = Date.now();
            copy.dup_key = buildDupKey(copy);
            await db.collection.add(copy);
            await db.wishlist.delete(item.id);
            await markCardAddedToCollection();
            closeModal();
            await renderSummary();
            await renderContent();
            showToast('Spostata in collezione');
          });
          modalBody.querySelector('#del-wish-btn').addEventListener('click', async () => {
            await db.wishlist.delete(item.id);
            closeModal();
            await renderSummary();
            await renderContent();
            showToast('Rimossa dalla wishlist');
          });
          modalBody.querySelector('#close-wish-btn').addEventListener('click', closeModal);
        });
      });
      return;
    }

    const rawRows = (await db.collection.toArray()).filter(matchesFilters);
    const grouped = groupCollectionCopies(rawRows).sort((a, b) => {
      if (state.sortBy === 'price-desc') return (b.representative.price_eur || 0) - (a.representative.price_eur || 0);
      if (state.sortBy === 'price-asc') return (a.representative.price_eur || 0) - (b.representative.price_eur || 0);
      if (state.sortBy === 'set') return String(a.representative.set_code || '').localeCompare(String(b.representative.set_code || ''));
      return String(a.representative.name || '').localeCompare(String(b.representative.name || ''));
    });

    if (!grouped.length) {
      content.innerHTML = '<p class="muted">Nessuna carta trovata con i filtri attivi.</p>';
      return;
    }

    content.innerHTML = `
      <div class="${state.viewMode === 'grid' ? 'cards-grid' : 'cards-list'}">
        ${grouped.map((g) => {
          const r = g.representative;
          const badge = g.count > 1 ? `<span class="dup-badge">×${g.count}</span>` : '';
          if (state.viewMode === 'grid') {
            return `
              <div class="card-tile" data-group-key="${escapeHtml(g.key)}">
                ${badge}
                <img src="${escapeHtml(r.image_url)}" alt="${escapeHtml(r.name)}" loading="lazy" />
                <div class="card-tile-name">${escapeHtml(r.name)}</div>
              </div>
            `;
          }
          return `
            <div class="card-row" data-group-key="${escapeHtml(g.key)}">
              <img src="${escapeHtml(r.image_url)}" alt="${escapeHtml(r.name)}" loading="lazy" />
              <div class="card-row-info">
                <div class="card-row-title">${escapeHtml(r.name)}${badge}</div>
                <div class="card-row-sub">${escapeHtml((r.set_code || '').toUpperCase())} #${escapeHtml(r.collector_number)} • ${escapeHtml((r.lang || '').toUpperCase())} • ${escapeHtml(r.condition || 'NM')}${r.foil ? ' • Foil' : ''}</div>
              </div>
              <div class="card-row-price">€ ${Number(r.price_eur || 0).toFixed(2)}</div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    const groupMap = new Map(grouped.map((g) => [g.key, g.copies]));
    content.querySelectorAll('[data-group-key]').forEach((el) => {
      el.addEventListener('click', () => {
        const copies = groupMap.get(el.dataset.group-key) || [];
        if (copies.length) openCopiesDetailModal(copies);
      });
    });
  }

  container.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.tab = btn.dataset.tab;
      container.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      await renderContent();
    });
  });

  container.querySelector('#col-search').addEventListener('input', async (e) => {
    state.search = e.target.value;
    await renderContent();
  });

  container.querySelector('#col-filter-toggle').addEventListener('click', () => {
    state.filtersOpen = !state.filtersOpen;
    container.querySelector('#col-filters').classList.toggle('hidden', !state.filtersOpen);
  });

  container.querySelector('#col-view-toggle').addEventListener('click', async (e) => {
    state.viewMode = state.viewMode === 'list' ? 'grid' : 'list';
    e.target.textContent = state.viewMode === 'list' ? 'Griglia' : 'Lista';
    await renderContent();
  });

  container.querySelectorAll('[data-color]').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const c = chip.dataset.color;
      if (state.colors.has(c)) state.colors.delete(c); else state.colors.add(c);
      chip.classList.toggle('on', state.colors.has(c));
      await renderContent();
    });
  });

  container.querySelectorAll('[data-rarity]').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const r = chip.dataset.rarity;
      if (state.rarities.has(r)) state.rarities.delete(r); else state.rarities.add(r);
      chip.classList.toggle('on', state.rarities.has(r));
      await renderContent();
    });
  });

  container.querySelector('#col-folder-filter').addEventListener('change', async (e) => {
    state.folderId = e.target.value;
    await renderContent();
  });

  container.querySelector('#col-sort').addEventListener('change', async (e) => {
    state.sortBy = e.target.value;
    await renderContent();
  });

  await refreshFolderSelect();
  await renderSummary();
  await renderContent();
}

function escapeHtml(str) {
  return String(str ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}
