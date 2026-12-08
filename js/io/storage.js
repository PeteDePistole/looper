// Sessioiden tallennus laitteelle (IndexedDB). Metatiedot ja ääni erillään,
// jotta listaus on nopea eikä lataa ääntä muistiin.

const DB_NAME = 'loopper';
const DB_VER = 1;
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const rq = indexedDB.open(DB_NAME, DB_VER);
      rq.onupgradeneeded = () => {
        const d = rq.result;
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio', { keyPath: 'id' });
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }
  return dbPromise;
}

function tx(stores, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Tallennus keskeytyi'));
  }));
}

const req = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

export async function requestPersistence() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch { /* */ }
  return false;
}

export async function listSessions() {
  const all = await tx(['meta'], 'readonly', (t) => req(t.objectStore('meta').getAll()));
  return (all || []).sort((a, b) => b.updated - a.updated);
}

/** data = Engine.dump():n tulos */
export async function saveSession(data, name) {
  const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(16).slice(2);
  const now = Date.now();
  const tracks = data.tracks.map(({ l, r, ...rest }) => rest);
  const seconds = data.tracks.length ? Math.max(...data.tracks.map((t) => t.len)) / data.sr : 0;
  const meta = {
    id, name, created: now, updated: now, sr: data.sr,
    master: data.master, masterTrack: data.masterTrack, loopBeats: data.loopBeats || 0, tracks, seconds,
  };
  const audio = { id, tracks: data.tracks.map((t) => ({ i: t.i, l: t.l, r: t.r })) };
  await tx(['meta', 'audio'], 'readwrite', (t) => {
    t.objectStore('meta').put(meta);
    t.objectStore('audio').put(audio);
  });
  return meta;
}

export async function loadSession(id) {
  const [meta, audio] = await tx(['meta', 'audio'], 'readonly', (t) => Promise.all([
    req(t.objectStore('meta').get(id)),
    req(t.objectStore('audio').get(id)),
  ]));
  if (!meta || !audio) throw new Error('Sessiota ei löytynyt');
  const tracks = meta.tracks.map((t) => {
    const a = audio.tracks.find((x) => x.i === t.i);
    return { ...t, l: a.l, r: a.r };
  });
  return { ...meta, tracks };
}

export async function deleteSession(id) {
  await tx(['meta', 'audio'], 'readwrite', (t) => {
    t.objectStore('meta').delete(id);
    t.objectStore('audio').delete(id);
  });
}

export async function renameSession(id, name) {
  await tx(['meta'], 'readwrite', async (t) => {
    const store = t.objectStore('meta');
    const m = await req(store.get(id));
    if (m) { m.name = name; m.updated = Date.now(); store.put(m); }
  });
}
