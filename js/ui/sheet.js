// Sivupaneeli ja lomakeapurit – kaikki kuvakkeina, nimet vain ruudunlukijalle ja vihjeinä.
import { icons } from './icons.js';

let current = null;

/** title = saavutettava nimi, iconName = otsikkokuvake */
export function openSheet(iconName, title, build) {
  closeSheet();
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.innerHTML = `
    <div class="sheet-bg"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="${title}">
      <div class="sheet-head">
        <h2 class="sheet-title"><span class="sheet-ico">${icons[iconName] || ''}</span><span>${title}</span></h2>
        <button class="icon-btn sheet-x" aria-label="Sulje" title="Sulje">${icons.x}</button>
      </div>
      <div class="sheet-body"></div>
    </div>`;
  document.body.appendChild(wrap);
  const body = wrap.querySelector('.sheet-body');
  const close = () => {
    if (current !== api) return;
    current = null;
    wrap.classList.remove('open');
    if (api.onClose) api.onClose();
    setTimeout(() => wrap.remove(), 260);
  };
  const api = { el: wrap, body, close, onClose: null };
  current = api;
  wrap.querySelector('.sheet-bg').addEventListener('click', close);
  wrap.querySelector('.sheet-x').addEventListener('click', close);
  build(body, api);
  requestAnimationFrame(() => wrap.classList.add('open'));
  return api;
}

export function closeSheet() { if (current) current.close(); }

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

/** Kuvakenappi. Jos label annetaan, teksti näkyy kuvakkeen vieressä (valikoissa). */
export function iconBtn(iconName, name, onClick, cls = 'btn icon', label = '') {
  const html = icons[iconName] + (label ? `<span class="lbl">${label}</span>` : '');
  return h('button', { class: cls + (label ? ' labeled' : ''), 'aria-label': name, title: name, html, onclick: onClick });
}

/** Liukusäädin: kuvake ja nimi ylhäällä, lukuarvo oikealla, säädin alla. */
export function slider({ icon, name, label, min, max, step, value, format, onInput, bare = false }) {
  const out = h('span', { class: 'val' }, format ? format(value) : '');
  const input = h('input', { type: 'range', min, max, step, value, 'aria-label': name, title: name });
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    if (format) out.textContent = format(v);
    onInput(v);
  });
  // bare: pelkkä säädin; lukuarvo (row.valueEl) sijoitetaan muualle, esim. osion otsikkoon.
  const row = bare
    ? h('label', { class: 'field bare' }, input)
    : h('label', { class: 'field' },
      h('span', { class: 'f-ico', html: icons[icon] }),
      h('span', { class: 'f-name' }, label || name),
      out, input);
  row.valueEl = out;
  row.setValue = (v) => { input.value = v; if (format) out.textContent = format(v); };
  return row;
}

/** Otsikkorivi osiolle: kuvake + teksti. */
export function section(iconName, label) {
  return h('div', { class: 'section' }, h('span', { class: 'f-ico', html: icons[iconName] }), h('span', {}, label));
}

/** Segmenttivalinta: kuvake + teksti. options: [{ value, icon, name, label }] */
export function segmented(options, value, onPick) {
  const wrap = h('div', { class: 'seg', role: 'radiogroup' });
  const render = (v) => wrap.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === String(v);
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  for (const o of options) {
    wrap.append(h('button', {
      role: 'radio', 'data-v': String(o.value), 'aria-label': o.name, title: o.name,
      html: (o.icon ? icons[o.icon] : '') + (o.label ? `<span>${o.label}</span>` : ''),
      onclick: () => { render(o.value); onPick(o.value); },
    }));
  }
  render(value);
  return wrap;
}

/** Ilmoitus kuvakkeena. tone: 'ok' | 'warn' | 'neutral'. name luetaan ruudunlukijalla. */
let toastTimer = 0;
export function toast(iconName, name = '', tone = 'neutral', ms = 1600) {
  let el = document.querySelector('.toast');
  if (!el) { el = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.append(el); }
  el.className = 'toast ' + tone;
  el.innerHTML = icons[iconName] || icons.check;
  el.setAttribute('aria-label', name);
  el.title = name;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/** Kuvakenappi, joka vaatii pitkän painalluksen (vaaralliset toiminnot). */
export function holdButton(iconName, name, onDone, { ms = 900, cls = 'btn icon danger', label = '' } = {}) {
  const html = icons[iconName] + (label ? `<span class="lbl">${label}</span>` : '');
  const b = h('button', { class: cls + ' hold' + (label ? ' labeled' : ''), 'aria-label': name, title: name },
    h('span', { class: 'fill' }), h('span', { class: 'txt', html }));
  let timer = 0;
  const start = (e) => {
    e.preventDefault();
    b.classList.add('holding');
    b.style.setProperty('--hold', ms + 'ms');
    timer = setTimeout(() => { b.classList.remove('holding'); onDone(); }, ms);
  };
  const stop = () => { clearTimeout(timer); b.classList.remove('holding'); };
  b.addEventListener('pointerdown', start);
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('pointercancel', stop);
  b.addEventListener('keydown', (e) => { if (e.key === 'Enter') onDone(); });
  return b;
}
