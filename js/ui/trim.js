// Ensimmäisen loopin trimmaus alusta ja lopusta.
//
// Toimintaperiaate:
//  - Avattaessa haetaan kaikkien raitojen ääni (dump). Se on trimmauksen lähde,
//    joten trimmauksen voi tämän istunnon aikana myös palauttaa ja leventää.
//  - Kaikki raidat ovat saman mittaisia, joten sama ikkuna [a, b) leikataan
//    jokaisesta raidasta samasta musiikillisesta kohdasta.
//  - Muutos kuuluu heti: uudet puskurit lähetetään moottoriin, ja toisto jatkuu.
//  - Sauma ristihäivytetään (8 ms), jotta loopin kohdalle ei synny naksahdusta.
//
// Tarkkuus: yleiskuva karkeaan siirtoon, alku- ja loppunäkymät zoomattuina
// (näytteen tarkkuuteen asti), siirto ±1 näyte / ±1 ms / ±10 ms, nollakohtaan
// kohdistus ja saumanäkymä, josta näkee loopin jatkuvuuden.
import { ST } from '../audio/engine.js';
import { icons } from './icons.js';
import { toast } from './sheet.js';

const XFADE_SEC = 0.008;
const MIN_SEC = 0.05;
const SPANS_MS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
const MIP = 64;   // yleiskuvan esilaskettu lohko (näytettä)

const mod = (a, n) => ((a % n) + n) % n;

export async function openTrimmer(engine, { onClose } = {}) {
  const st = engine.state;
  if (!st || !st.master) { toast('empty', 'Ei trimmattavaa loopia', 'warn'); return; }
  if (st.tracks.some((t) => t.s === ST.REC || t.s === ST.CLOSING || t.s === ST.DUB)) {
    toast('wait', 'Lopeta nauhoitus ensin', 'warn'); return;
  }
  let data;
  try { data = await engine.dump(); } catch { toast('alert', 'Loopin haku epäonnistui', 'warn'); return; }
  const L0 = data.master, sr = data.sr;
  const tracks = data.tracks;
  if (!tracks.length || tracks.some((t) => t.len !== L0)) {
    toast('alert', 'Raidat ovat eri mittaisia: trimmaus ei ole käytettävissä', 'warn', 2800);
    return;
  }
  const ref = tracks.find((t) => t.i === data.masterTrack) || tracks[0];
  const X = Math.round(XFADE_SEC * sr);
  const minLen = Math.max(Math.round(MIN_SEC * sr), 2 * X + 2);

  // Viiteraidan mono-signaali piirtoon ja nollakohtiin.
  const mono = new Float32Array(L0);
  for (let i = 0; i < L0; i++) mono[i] = (ref.l[i] + ref.r[i]) * 0.5;
  const nb = Math.ceil(L0 / MIP);
  const mipMin = new Float32Array(nb), mipMax = new Float32Array(nb);
  for (let k = 0; k < nb; k++) {
    let lo = 0, hi = 0;
    for (let i = k * MIP, e = Math.min(L0, i + MIP); i < e; i++) { const v = mono[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    mipMin[k] = lo; mipMax[k] = hi;
  }
  // Raidan t indeksi, joka soi viiteraidan kohdan x kanssa samaan aikaan.
  const offs = tracks.map((t) => mod(t.phase - ref.phase, L0));

  let a = 0, b = L0;              // ikkuna lähteen koordinaateissa
  let applied = { a: 0, b: L0 };  // moottorissa oleva ikkuna
  let commitTimer = 0;
  let snap = true;

  // ------------------------------------------------------------ DOM
  const root = document.createElement('div');
  root.className = 'trim';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Trimmaa loop');
  root.innerHTML = `
    <header class="trim-head">
      <h2 class="sheet-title"><span class="sheet-ico">${icons.trim}</span><span>Trimmaa loop</span></h2>
      <div class="trim-len"><b class="len"></b><small class="orig"></small></div>
      <div class="trim-actions">
        <button class="btn icon labeled reset">${icons.refresh}<span class="lbl">Palauta</span></button>
        <button class="btn icon labeled cancel">${icons.x}<span class="lbl">Peru</span></button>
        <button class="btn icon labeled primary done">${icons.check}<span class="lbl">Valmis</span></button>
      </div>
    </header>
    <div class="trim-over"><canvas aria-label="Koko loop: vedä alku- tai loppukahvaa"></canvas></div>
    <div class="trim-panes">
      ${pane('start', 'Alku')}
      ${pane('end', 'Loppu')}
    </div>
    <div class="trim-pane seam">
      <div class="tp-head"><span class="f-ico">${icons.loop}</span><span class="f-name">Sauma: loppu → alku</span><span class="val seam-val"></span>
        <span class="grow"></span>
        <button class="icon-btn z-out" data-p="seam" aria-label="Loitonna" title="Loitonna">${icons.zoomOut}</button>
        <button class="icon-btn z-in" data-p="seam" aria-label="Lähennä" title="Lähennä">${icons.zoomIn}</button>
      </div>
      <canvas aria-label="Saumanäkymä"></canvas>
    </div>
    <div class="trim-foot">
      <button class="seg-btn snap on" aria-pressed="true">${icons.zero}<span>Kohdista nollakohtaan vedettäessä</span></button>
      <p class="hint">Vedä yleiskuvan kahvoja karkeasti. Tarkenna alku- ja loppunäkymissä vetämällä aaltomuotoa tai napeilla. Muutos kuuluu heti.</p>
    </div>`;
  document.body.append(root);
  requestAnimationFrame(() => root.classList.add('open'));

  function pane(id, title) {
    // [teksti, siirto]: millisekunteja tai yksi näyte (n-/n+)
    const nudges = [['−10 ms', -10], ['−1 ms', -1], ['−1', 'n-'], ['+1', 'n+'], ['+1 ms', 1], ['+10 ms', 10]];
    return `
      <div class="trim-pane" data-p="${id}">
        <div class="tp-head">
          <span class="f-ico">${id === 'start' ? icons.countin : icons.stop}</span>
          <span class="f-name">${title}</span><span class="val pos"></span>
          <span class="grow"></span>
          <button class="icon-btn z-out" data-p="${id}" aria-label="Loitonna" title="Loitonna">${icons.zoomOut}</button>
          <span class="span-val"></span>
          <button class="icon-btn z-in" data-p="${id}" aria-label="Lähennä" title="Lähennä">${icons.zoomIn}</button>
        </div>
        <canvas aria-label="${title}: vedä aaltomuotoa tarkentaaksesi"></canvas>
        <div class="tp-nudge">
          ${nudges.map(([label, v]) => `<button class="nudge" data-p="${id}" data-v="${v}" aria-label="${title} ${label}${typeof v === 'string' ? ' näyte' : ''}">${label}</button>`).join('')}
          <button class="nudge zc" data-p="${id}" aria-label="${title}: lähimpään nollakohtaan" title="Lähimpään nollakohtaan">${icons.zero}</button>
        </div>
      </div>`;
  }

  const q = (s) => root.querySelector(s);
  const over = q('.trim-over canvas');
  const cv = { start: q('[data-p="start"] canvas'), end: q('[data-p="end"] canvas'), seam: q('.seam canvas') };
  const zoom = { start: 6, end: 6, seam: 4 };   // indeksi SPANS_MS:ään

  // ------------------------------------------------------------ apufunktiot
  const fmt = (n) => (n / sr).toFixed(4) + ' s';
  const clampA = (v) => Math.max(0, Math.min(Math.round(v), b - minLen));
  const clampB = (v) => Math.min(L0, Math.max(Math.round(v), a + minLen));
  function setPoint(which, v) {
    if (which === 'start') a = clampA(v); else b = clampB(v);
    redraw();
    scheduleCommit();
  }
  function zeroNear(x) {
    const R = Math.round(0.003 * sr);
    for (let k = 0; k <= R; k++) {
      for (const y of [x + k, x - k]) {
        if (y > 0 && y < L0 && (mono[y - 1] <= 0) !== (mono[y] <= 0)) return y;
      }
    }
    return x;
  }

  // ------------------------------------------------------------ moottoriin
  function scheduleCommit(ms = 120) {
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, ms);
  }
  function commit() {
    clearTimeout(commitTimer);
    if (a === applied.a && b === applied.b) return;
    const s = engine.state;
    if (s && s.tracks.some((t) => t.s === ST.REC || t.s === ST.CLOSING || t.s === ST.DUB)) { scheduleCommit(300); return; }
    const N = b - a;
    const full = a === 0 && b === L0;
    const out = tracks.map((t, k) => {
      const off = offs[k];
      const l = new Float32Array(N), r = new Float32Array(N);
      for (let i = 0; i < N; i++) { const j = mod(a + i + off, L0); l[i] = t.l[j]; r[i] = t.r[j]; }
      if (!full) {
        // sauma: lopun viimeiset X näytettä häivytetään alkua edeltävään ääneen
        for (let j = 0; j < X; j++) {
          const p = (j + 0.5) / X * Math.PI / 2;
          const fi = Math.sin(p) ** 2, fo = Math.cos(p) ** 2;
          const e = mod(b - X + j + off, L0), s0 = mod(a - X + j + off, L0);
          l[N - X + j] = t.l[e] * fo + t.l[s0] * fi;
          r[N - X + j] = t.r[e] * fo + t.r[s0] * fi;
        }
      }
      return { i: t.i, l, r };
    });
    engine.retrim(out, N, a - applied.a);
    applied = { a, b };
  }

  // ------------------------------------------------------------ piirto
  let colors = null;
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const g = (n) => cs.getPropertyValue(n).trim();
    colors = { ink: g('--ink'), muted: g('--muted'), line: g('--line'), strong: g('--line-strong'), rec: g('--rec'), ok: g('--ok'), bg: g('--bg') };
  }
  function prep(c) {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return { g, w, h };
  }

  function drawOver() {
    const { g, w, h } = prep(over);
    const mid = h / 2, amp = h / 2 - 6;
    g.fillStyle = colors.line; g.fillRect(0, Math.round(mid), w, 1);
    for (let x = 0; x < w; x++) {
      const k0 = Math.floor(x / w * nb), k1 = Math.max(k0 + 1, Math.floor((x + 1) / w * nb));
      let lo = 0, hi = 0;
      for (let k = k0; k < k1 && k < nb; k++) { if (mipMin[k] < lo) lo = mipMin[k]; if (mipMax[k] > hi) hi = mipMax[k]; }
      const s = x / w * L0;
      g.fillStyle = s >= a && s < b ? colors.ink : colors.muted;
      g.globalAlpha = s >= a && s < b ? 1 : 0.35;
      g.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
    }
    g.globalAlpha = 1;
    const xa = a / L0 * w, xb = b / L0 * w;
    g.fillStyle = colors.bg; g.globalAlpha = 0.55;
    g.fillRect(0, 0, xa, h); g.fillRect(xb, 0, w - xb, h);
    g.globalAlpha = 1;
    // kahvat
    for (const [x, isStart] of [[xa, true], [xb, false]]) {
      g.fillStyle = colors.rec;
      g.fillRect(Math.round(x) - 1, 0, 2, h);
      g.beginPath();
      if (isStart) { g.moveTo(x, 0); g.lineTo(x + 12, 0); g.lineTo(x, 14); }
      else { g.moveTo(x, h); g.lineTo(x - 12, h); g.lineTo(x, h - 14); }
      g.fill();
    }
    // toistopää lähteen koordinaateissa
    const s = engine.state;
    const t = s && s.tracks[ref.i];
    if (t && t.len && t.p) {
      const head = applied.a + ((t.pos + (performance.now() - stamp) / 1000 * sr) % t.len);
      const x = head / L0 * w;
      g.fillStyle = colors.ok; g.fillRect(Math.round(x), 0, 1, h);
    }
  }

  // Yksityiskohta: näytteet getS(i), i ∈ [0, S); shade(i) himmentää pois jäävän osan.
  function drawDetail(c, S, getS, shade, marks) {
    const { g, w, h } = prep(c);
    const mid = h / 2, amp = h / 2 - 6;
    g.fillStyle = colors.line; g.fillRect(0, Math.round(mid), w, 1);
    const spp = S / w;
    if (spp > 1) {
      for (let x = 0; x < w; x++) {
        const i0 = Math.floor(x * spp), i1 = Math.max(i0 + 1, Math.floor((x + 1) * spp));
        let lo = Infinity, hi = -Infinity;
        for (let i = i0; i < i1; i++) { const v = getS(i); if (v === null) continue; if (v < lo) lo = v; if (v > hi) hi = v; }
        if (lo === Infinity) continue;
        const dim = shade(i0);
        g.fillStyle = dim ? colors.muted : colors.ink;
        g.globalAlpha = dim ? 0.35 : 1;
        g.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
      }
    } else {
      // näytetaso: viiva ja pisteet
      g.lineWidth = 1.4;
      let prevDim = null;
      g.beginPath();
      for (let i = 0; i < S; i++) {
        const v = getS(i); if (v === null) continue;
        const x = (i + 0.5) / spp, y = mid - v * amp;
        const dim = shade(i);
        if (dim !== prevDim) {
          if (prevDim !== null) { g.lineTo(x, y); g.stroke(); }
          g.beginPath(); g.strokeStyle = dim ? colors.muted : colors.ink; g.globalAlpha = dim ? 0.4 : 1;
          g.moveTo(x, y); prevDim = dim;
        } else g.lineTo(x, y);
      }
      g.stroke();
      g.globalAlpha = 1;
      if (spp < 0.25) {
        g.fillStyle = colors.ink;
        for (let i = 0; i < S; i++) { const v = getS(i); if (v === null) continue; g.fillRect((i + 0.5) / spp - 1.5, mid - v * amp - 1.5, 3, 3); }
      }
    }
    g.globalAlpha = 1;
    for (const [x, col] of marks) { g.fillStyle = col; g.fillRect(Math.round(x * w) - 1, 0, 2, h); }
  }

  const spanOf = (p) => Math.max(8, Math.round(SPANS_MS[zoom[p]] / 1000 * sr));
  function drawPanes() {
    for (const p of ['start', 'end']) {
      const S = spanOf(p);
      const center = p === 'start' ? a : b;
      const lo = center - Math.floor(S / 2);
      drawDetail(cv[p], S, (i) => { const x = lo + i; return x >= 0 && x < L0 ? mono[x] : null; },
        (i) => (p === 'start' ? lo + i < a : lo + i >= b),
        [[0.5, colors.rec]]);
      const head = root.querySelector(`[data-p="${p}"] .tp-head`);
      head.querySelector('.pos').textContent = p === 'start'
        ? fmt(a) : `${fmt(b)}  (−${((L0 - b) / sr).toFixed(4)})`;
      head.querySelector('.span-val').textContent = SPANS_MS[zoom[p]] + ' ms';
    }
    // sauma: loopin loppu (ristihäivytettynä) ja sitä seuraava alku
    const S = spanOf('seam'), half = Math.floor(S / 2);
    const full = a === 0 && b === L0;
    drawDetail(cv.seam, S, (i) => {
      const k = i - half;
      if (k >= 0) return mono[mod(a + k, L0)];
      const v = mono[mod(b + k, L0)];
      if (full || k < -X) return v;
      const j = k + X, p = (j + 0.5) / X * Math.PI / 2;
      return v * Math.cos(p) ** 2 + mono[mod(a - X + j, L0)] * Math.sin(p) ** 2;
    }, () => false, [[half / S, colors.rec]]);
    q('.seam-val').textContent = SPANS_MS[zoom.seam] + ' ms';
    q('.len').textContent = ((b - a) / sr).toFixed(4) + ' s';
    q('.orig').textContent = (a || b !== L0) ? `alkuperäinen ${(L0 / sr).toFixed(4)} s` : '';
  }

  function redraw() {
    if (!colors) readColors();
    drawOver();
    drawPanes();
  }

  // ------------------------------------------------------------ toistopään animointi
  let stamp = performance.now();
  const onState = () => { stamp = performance.now(); };
  engine.addEventListener('state', onState);
  let raf = 0;
  const loop = () => { drawOver(); raf = requestAnimationFrame(loop); };

  // ------------------------------------------------------------ vuorovaikutus
  // Yleiskuva: tartu lähimpään kahvaan ja vedä.
  over.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    over.setPointerCapture(e.pointerId);
    const rect = over.getBoundingClientRect();
    const toS = (cx) => (cx - rect.left) / rect.width * L0;
    const s0 = toS(e.clientX);
    const which = Math.abs(s0 - a) <= Math.abs(s0 - b) ? 'start' : 'end';
    const move = (ev) => {
      const v = toS(ev.clientX);
      if (which === 'start') a = clampA(v); else b = clampB(v);
      redraw();
    };
    move(e);
    const up = () => {
      over.removeEventListener('pointermove', move);
      over.removeEventListener('pointerup', up);
      over.removeEventListener('pointercancel', up);
      if (snap) { if (which === 'start') a = clampA(zeroNear(a)); else b = clampB(zeroNear(b)); }
      redraw();
      scheduleCommit(0);
    };
    over.addEventListener('pointermove', move);
    over.addEventListener('pointerup', up);
    over.addEventListener('pointercancel', up);
  });

  // Yksityiskohdat: vedä aaltomuotoa (kuin vierittäisi) → kohta siirtyy tarkasti.
  for (const p of ['start', 'end']) {
    const c = cv[p];
    c.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      let lastX = e.clientX, acc = p === 'start' ? a : b;
      const move = (ev) => {
        const spp = spanOf(p) / c.clientWidth;
        acc -= (ev.clientX - lastX) * spp;
        lastX = ev.clientX;
        if (p === 'start') a = clampA(acc); else b = clampB(acc);
        redraw();
      };
      const up = () => {
        c.removeEventListener('pointermove', move);
        c.removeEventListener('pointerup', up);
        c.removeEventListener('pointercancel', up);
        if (snap && spanOf(p) / c.clientWidth > 1) {   // näytetasolla ei kohdisteta: käyttäjä valitsee tarkasti
          if (p === 'start') a = clampA(zeroNear(a)); else b = clampB(zeroNear(b));
        }
        redraw();
        scheduleCommit(0);
      };
      c.addEventListener('pointermove', move);
      c.addEventListener('pointerup', up);
      c.addEventListener('pointercancel', up);
    });
  }

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const p = btn.dataset.p;
    if (btn.classList.contains('nudge')) {
      const cur = p === 'start' ? a : b;
      if (btn.classList.contains('zc')) { setPoint(p, zeroNear(cur)); return; }
      const v = btn.dataset.v;
      const d = v === 'n-' ? -1 : v === 'n+' ? 1 : Math.round(parseFloat(v) / 1000 * sr);
      setPoint(p, cur + d);
    } else if (btn.classList.contains('z-in')) { zoom[p] = Math.max(0, zoom[p] - 1); drawPanes(); }
    else if (btn.classList.contains('z-out')) { zoom[p] = Math.min(SPANS_MS.length - 1, zoom[p] + 1); drawPanes(); }
    else if (btn.classList.contains('snap')) {
      snap = !snap; btn.classList.toggle('on', snap); btn.setAttribute('aria-pressed', String(snap));
    } else if (btn.classList.contains('reset')) { a = 0; b = L0; redraw(); scheduleCommit(0); }
    else if (btn.classList.contains('cancel')) { a = 0; b = L0; commit(); close(); toast('x', 'Trimmaus peruttu'); }
    else if (btn.classList.contains('done')) {
      commit(); close();
      if (applied.a || applied.b !== L0) toast('trim', 'Loop trimmattu', 'ok');
    }
  });

  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); commit(); close(); } };
  window.addEventListener('keydown', onKey, true);
  const ro = new ResizeObserver(() => redraw());
  ro.observe(root);

  function close() {
    cancelAnimationFrame(raf);
    clearTimeout(commitTimer);
    ro.disconnect();
    engine.removeEventListener('state', onState);
    window.removeEventListener('keydown', onKey, true);
    root.classList.remove('open');
    setTimeout(() => root.remove(), 250);
    if (onClose) onClose();
  }

  redraw();
  raf = requestAnimationFrame(loop);
}
