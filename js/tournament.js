import { db } from './db.js';

export async function renderTournamentsView(container, { showToast }) {
  let tab = 'life';
  let playerCount = 2;
  let lives = [20, 20, 20, 20];
  let cmdDamage = [0, 0, 0, 0];

  function draw() {
    container.innerHTML = `
      <div class="tourney-tabs">
        <button class="tab-btn ${tab === 'life' ? 'active' : ''}" data-ttab="life" type="button">Life Counter</button>
        <button class="tab-btn ${tab === 'bracket' ? 'active' : ''}" data-ttab="bracket" type="button">Tornei &amp; Bracket</button>
      </div>
      <div id="tourney-body"></div>
    `;

    container.querySelectorAll('[data-ttab]').forEach((b) => b.addEventListener('click', () => {
      tab = b.dataset.ttab;
      draw();
    }));

    if (tab === 'life') drawLife();
    else drawBracket();
  }

  function drawLife() {
    const body = container.querySelector('#tourney-body');
    const startLife = playerCount === 4 ? 40 : 20;
    body.innerHTML = `
      <div class="match-row" style="margin-bottom:10px;">
        <div style="display:flex; gap:6px;">
          <button class="btn-chip" id="p2-btn" type="button">2P (20)</button>
          <button class="btn-chip" id="p4-btn" type="button">4P (40)</button>
        </div>
        <button class="btn-chip" id="reset-life-btn" type="button">Reset</button>
      </div>
      <div class="life-grid">
        ${Array.from({ length: playerCount }).map((_, idx) => `
          <div class="life-pod">
            <strong>Giocatore ${idx + 1}</strong>
            <div class="life-total">${lives[idx]}</div>
            <div class="life-btns">
              <button class="life-btn" data-l="${idx}:-5" type="button">-5</button>
              <button class="life-btn" data-l="${idx}:-1" type="button">-1</button>
              <button class="life-btn" data-l="${idx}:1" type="button">+1</button>
              <button class="life-btn" data-l="${idx}:5" type="button">+5</button>
            </div>
            <div class="match-row" style="width:100%; font-size:0.78rem;">
              <span>Cmd Dmg: ${cmdDamage[idx]}</span>
              <button class="btn-chip" data-cmd="${idx}" type="button">+1 Cmd</button>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    body.querySelector('#p2-btn').addEventListener('click', () => { playerCount = 2; lives = [20,20,20,20]; cmdDamage = [0,0,0,0]; drawLife(); });
    body.querySelector('#p4-btn').addEventListener('click', () => { playerCount = 4; lives = [40,40,40,40]; cmdDamage = [0,0,0,0]; drawLife(); });
    body.querySelector('#reset-life-btn').addEventListener('click', () => { lives = Array(4).fill(startLife); cmdDamage = [0,0,0,0]; drawLife(); });
    body.querySelectorAll('[data-l]').forEach((b) => b.addEventListener('click', () => {
      const [i, d] = b.dataset.l.split(':').map(Number);
      lives[i] = Math.max(0, lives[i] + d);
      drawLife();
    }));
    body.querySelectorAll('[data-cmd]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.cmd);
      cmdDamage[i] += 1;
      drawLife();
    }));
  }

  async function drawBracket() {
    const body = container.querySelector('#tourney-body');
    const tournaments = await db.tournaments.toArray();
    const current = tournaments[tournaments.length - 1] || null;

    body.innerHTML = `
      <div class="modal-box">
        <label class="chip-label">Nuovo torneo (1 giocatore per riga)</label>
        <textarea id="tourney-players" class="textarea-box" placeholder="Alice\nBob\nCarla\nDavide"></textarea>
        <button id="create-tourney-btn" class="btn-primary" type="button">Genera Bracket</button>
      </div>
      <div id="bracket-list">
        ${current ? (current.rounds || []).map((m, idx) => `
          <div class="match-card">
            <div class="match-row">
              <strong>Round ${m.round} · Tavolo ${idx + 1}</strong>
              <span>${escapeHtml(m.winner || 'In corso')}</span>
            </div>
            <div class="match-row">
              <button class="btn-chip win-btn" data-m="${idx}" data-w="${escapeHtml(m.p1)}" type="button">Vince ${escapeHtml(m.p1)}</button>
              <button class="btn-chip win-btn" data-m="${idx}" data-w="${escapeHtml(m.p2)}" type="button">Vince ${escapeHtml(m.p2)}</button>
            </div>
          </div>
        `).join('') : '<p class="muted">Nessun bracket attivo.</p>'}
      </div>
    `;

    body.querySelector('#create-tourney-btn').addEventListener('click', async () => {
      const players = body.querySelector('#tourney-players').value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (players.length < 2) return showToast('Inserisci almeno 2 giocatori');
      const rounds = [];
      for (let i = 0; i < players.length; i += 2) {
        rounds.push({ round: 1, p1: players[i], p2: players[i + 1] || 'BYE', winner: players[i + 1] ? '' : players[i] });
      }
      await db.tournaments.add({ name: `Torneo ${new Date().toLocaleDateString('it-IT')}`, players, rounds, created_at: Date.now() });
      showToast('Bracket generato');
      await drawBracket();
    });

    body.querySelectorAll('.win-btn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!current) return;
      const mIdx = Number(btn.dataset.m);
      current.rounds[mIdx].winner = btn.dataset.w;
      await db.tournaments.update(current.id, { rounds: current.rounds });
      showToast(`Vincitore: ${btn.dataset.w}`);
      await drawBracket();
    }));
  }

  draw();
}

function escapeHtml(str) {
  return String(str ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}
