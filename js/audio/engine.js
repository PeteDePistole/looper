// Pääsäikeen puoli äänimoottorista: AudioContext, sisääntulo, viestit workletille.

export const ST = { EMPTY: 0, REC: 1, CLOSING: 2, PLAY: 3, DUB: 4, STOP: 5 };

/** Äänivirran näytetaajuus (0, jos selain ei kerro sitä). */
function streamRate(stream) {
  try {
    const tr = stream.getAudioTracks()[0];
    const s = tr && tr.getSettings ? tr.getSettings() : {};
    const r = s.sampleRate | 0;
    return r >= 8000 && r <= 192000 ? r : 0;
  } catch { return 0; }
}

/** Luo äänikonteksti halutulla näytetaajuudella; jos ei onnistu, oletustaajuudella. */
function createContext(rate) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (rate) {
    try { return new AC({ latencyHint: 'interactive', sampleRate: rate }); } catch { /* ei tukea */ }
  }
  return new AC({ latencyHint: 'interactive' });
}
// Raitojen enimmäismäärä. Moottori varaa nämä heti; käyttöliittymä näyttää
// niistä vain lisätyt (tyhjät raidat eivät kuormita äänisäiettä).
export const MAX_TRACKS = 8;

export class Engine extends EventTarget {
  constructor() {
    super();
    this.ctx = null;
    this.node = null;
    this.inputBus = null;
    this.micSource = null;
    this.micStream = null;
    this.inputLabel = '';
    this.inputDeviceId = '';
    this.preferredDevice = '';
    this.inCh = -1;
    this.routeNodes = null;
    this.diag = null;
    this.state = null;
    this.peaks = new Array(MAX_TRACKS).fill(null);
    this.dumps = new Map();
    this.dumpSeq = 0;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 48000; }

  /**
   * Käynnistä ääni. Kutsuttava käyttäjän eleestä (iOS).
   * micFirst: avaa sisääntulo ennen AudioContextia, jolloin konteksti syntyy
   * valmiiksi USB-laitteen reitille ja näytetaajuudelle (äänen uudelleenkäynnistys).
   */
  async start({ mic = true, micFirst = false } = {}) {
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* ei tukea */ }
    let micError = null;
    let early = null;
    if (mic && micFirst) {
      try { early = await this.acquire(this.preferredDevice); } catch (e) { micError = e; }
    }
    // Paras laatu: äänimoottori ajetaan laitteen omalla näytetaajuudella, jolloin
    // selaimen ei tarvitse muuntaa taajuutta (muunnos heikentää ääntä hieman).
    const want = (early && streamRate(early)) || this.preferredRate || 0;
    const ctx = createContext(want);
    this.ctx = ctx;
    const resumed = ctx.resume();
    ctx.addEventListener('statechange', () => this.dispatchEvent(new CustomEvent('inputstate')));

    if (early) this.attach(early);
    else if (mic && !micFirst) {
      try { await this.openMic(); } catch (e) { micError = e; }
    }

    await ctx.audioWorklet.addModule(new URL('./looper-processor.js', import.meta.url));
    this.node = new AudioWorkletNode(ctx, 'looper', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { tracks: MAX_TRACKS },
    });
    this.node.port.onmessage = (e) => this.onMessage(e.data);
    this.inputBus = ctx.createGain();
    this.inputBus.connect(this.node);
    this.node.connect(ctx.destination);
    this.route();

    await Promise.race([resumed, new Promise((r) => setTimeout(r, 1500))]);
    return { micError };
  }

  /**
   * Käynnistä koko äänimoottori uudelleen nykyiselle äänireitille.
   * Loopit, asetukset ja raitojen tila säilyvät (dump → uusi konteksti → load).
   */
  async restart() {
    const hasLoops = this.state && this.state.tracks.some((t) => t.len > 0);
    const data = hasLoops ? await this.dump().catch(() => null) : null;
    const hadMic = this.hasMic || this.inputLost;
    this.preferredDevice = this.inputDeviceId || this.preferredDevice;
    const r = this.micStream ? streamRate(this.micStream) : 0;
    if (r) { this.preferredRate = r; this.rateTried = r; }
    this.closeMic();
    const old = this.ctx;
    try { this.node.disconnect(); } catch { /* */ }
    this.node = null; this.inputBus = null; this.state = null; this.diag = null;
    try { await old.close(); } catch { /* */ }
    const res = await this.start({ mic: hadMic, micFirst: true });
    if (data) this.load(data);
    return res;
  }

  /**
   * Avaa äänen sisääntulo. deviceId valitsee laitteen (esim. USB-C-syntikka);
   * ilman sitä käytetään järjestelmän oletusta.
   */
  async openMic(deviceId = this.preferredDevice) {
    // iOS sallii vain yhden kaappauksen kerrallaan: jos vanha virta on vielä
    // auki, uusi laite voi jäädä mykäksi. Suljetaan vanha ensin.
    this.closeMic();
    const stream = await this.acquire(deviceId);
    this.attach(stream);
    // Äänireitin vaihto (USB-laite) voi keskeyttää AudioContextin iOS:ssä.
    if (this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch { /* vaatii kosketuksen */ } }
    return this.inputLabel;
  }

  /** Pyydä äänivirta laitteelta (ei vielä kytketä mihinkään). */
  async acquire(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Selain ei tue äänen sisääntuloa');
    }
    // Ei mitään puheäänen käsittelyä: syntikan ääni sellaisenaan, stereona,
    // laitteen omalla näytetaajuudella ja suurimmalla bittisyvyydellä.
    const base = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      sampleSize: { ideal: 24 },
    };
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { ...base, deviceId: { exact: deviceId } } : base,
      });
    } catch (e) {
      // valittu laite puuttuu (irrotettu tai tunniste vaihtunut): oletuslaite
      if (!deviceId || e.name === 'NotAllowedError') throw e;
      return navigator.mediaDevices.getUserMedia({ audio: base });
    }
  }

  /** Kytke äänivirta äänimoottoriin. */
  attach(stream) {
    this.micStream = stream;
    this.inputLost = false;
    this.micSource = this.ctx.createMediaStreamSource(stream);
    this.diag = null;
    this.route();
    const track = stream.getAudioTracks()[0];
    this.inputLabel = track ? track.label : '';
    this.inputDeviceId = track && track.getSettings ? (track.getSettings().deviceId || '') : '';
    if (track) {
      track.onended = () => {
        if (this.micStream !== stream) return;
        this.inputLost = true;
        this.dispatchEvent(new CustomEvent('inputlost', { detail: this.inputLabel }));
      };
      const changed = () => this.dispatchEvent(new CustomEvent('inputstate'));
      track.onmute = changed;
      track.onunmute = changed;
    }
    this.dispatchEvent(new CustomEvent('input', { detail: { label: this.inputLabel, id: this.inputDeviceId } }));
  }

  /**
   * Sisääntulon reititys looperiin. inCh = -1: kanavat sellaisenaan (stereo);
   * inCh = k: kanavapari k, k+1 (monikanavaiset USB-laitteet).
   */
  route() {
    if (this.routeNodes) for (const n of this.routeNodes) { try { n.disconnect(); } catch { /* */ } }
    this.routeNodes = null;
    if (!this.micSource || !this.inputBus) return;
    try { this.micSource.disconnect(); } catch { /* */ }
    const k = this.inCh;
    if (k == null || k < 0) {
      this.micSource.connect(this.inputBus);
    } else {
      const sp = this.ctx.createChannelSplitter(8);
      const mg = this.ctx.createChannelMerger(2);
      this.micSource.connect(sp);
      sp.connect(mg, k, 0);
      sp.connect(mg, Math.min(7, k + 1), 1);
      mg.connect(this.inputBus);
      this.routeNodes = [sp, mg];
    }
    this.diag = null;  // mittarit kytketään uudelleen
  }

  setInputChannels(k) { this.inCh = k; this.route(); }

  /** Huipputaso kanavittain suoraan äänivirrasta (ohittaa looperin). */
  channelLevels(n = 2) {
    if (!this.micSource || !this.ctx) return [];
    if (!this.diag || this.diag.src !== this.micSource) {
      const sp = this.ctx.createChannelSplitter(8);
      const sink = this.ctx.createGain();
      sink.gain.value = 0;
      sink.connect(this.ctx.destination);
      const an = [];
      for (let i = 0; i < 8; i++) {
        const a = this.ctx.createAnalyser();
        a.fftSize = 512;
        sp.connect(a, i);
        a.connect(sink);
        an.push(a);
      }
      this.micSource.connect(sp);
      this.diag = { src: this.micSource, an, buf: new Float32Array(512) };
    }
    const out = [];
    for (let i = 0; i < Math.min(8, n); i++) {
      this.diag.an[i].getFloatTimeDomainData(this.diag.buf);
      let p = 0;
      for (const v of this.diag.buf) { const a = v < 0 ? -v : v; if (a > p) p = a; }
      out.push(p);
    }
    return out;
  }

  closeMic() {
    this.diag = null;
    if (this.routeNodes) for (const n of this.routeNodes) { try { n.disconnect(); } catch { /* */ } }
    this.routeNodes = null;
    if (this.micSource) { try { this.micSource.disconnect(); } catch { /* */ } }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => { t.onended = null; t.onmute = null; t.onunmute = null; t.stop(); });
    }
    this.micSource = null;
    this.micStream = null;
  }

  /** Vianetsintätiedot: sisääntulon ja AudioContextin tila. */
  /**
   * Laitteen näytetaajuus, jos se poikkeaa äänimoottorin taajuudesta ja
   * sovitusta ei ole vielä yritetty. Silloin kannattaa käynnistää ääni
   * uudelleen (restart), jolloin moottori luodaan laitteen taajuudella.
   */
  get rateMismatch() {
    const r = this.micStream ? streamRate(this.micStream) : 0;
    if (!r || !this.ctx || r === this.ctx.sampleRate || r === this.rateTried) return 0;
    return r;
  }

  inputInfo() {
    const ctx = this.ctx;
    const tr = this.micStream && this.micStream.getAudioTracks()[0];
    let s = {};
    try { s = (tr && tr.getSettings && tr.getSettings()) || {}; } catch { /* */ }
    return {
      label: tr ? tr.label : '',
      readyState: tr ? tr.readyState : 'none',
      muted: tr ? tr.muted : false,
      enabled: tr ? tr.enabled : false,
      sampleRate: s.sampleRate || 0,
      channelCount: s.channelCount || 0,
      ctxRate: ctx ? ctx.sampleRate : 0,
      ctxState: ctx ? ctx.state : 'none',
    };
  }

  /** Äänitulolaitteet. Nimet näkyvät vasta, kun käyttölupa on annettu. */
  async listInputs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  }

  get hasMic() { return !!this.micSource; }

  /** Arvio viiveestä (s), jos kalibrointia ei ole tehty. */
  estimateLatency() {
    const ctx = this.ctx;
    let inLat = 0.01;
    try {
      const s = this.micStream && this.micStream.getAudioTracks()[0].getSettings();
      if (s && typeof s.latency === 'number') inLat = s.latency;
    } catch { /* */ }
    const out = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
    const est = out + inLat;
    return est > 0.002 ? est : 0.02;
  }

  // ------------------------------------------------------------- komennot
  post(msg, transfer) { if (this.node) this.node.port.postMessage(msg, transfer || []); }
  tap(i) { this.post({ type: 'tap', track: i }); }
  stop(i) { this.post({ type: 'stop', track: i }); }
  play(i) { this.post({ type: 'play', track: i }); }
  clear(i) { this.post({ type: 'clear', track: i }); this.peaks[i] = null; }
  /** Trimmaus: tracks = [{i, l, r}] uudet puskurit, len = uusi pituus, shift ks. prosessori. */
  retrim(tracks, len, shift) {
    const transfer = [];
    for (const t of tracks) transfer.push(t.l.buffer, t.r.buffer);
    this.post({ type: 'retrim', tracks, len, shift }, transfer);
  }

  /** Poista raita i; seuraavat raidat siirtyvät yhden ylemmäs. */
  removeTrack(i) {
    this.post({ type: 'remove', track: i });
    this.peaks.splice(i, 1);
    this.peaks.push(null);
  }
  undo(i) { this.post({ type: 'undo', track: i }); }
  redo(i) { this.post({ type: 'redo', track: i }); }
  setParam(i, key, value) { this.post({ type: 'param', track: i, key, value }); }
  setGlobal(key, value) { this.post({ type: 'global', key, value }); }
  /** Metronomi: on, bpm, beats, vol, countIn, quant, loopBeats. */
  setMet(key, value) { this.post({ type: 'met', key, value }); }
  setLatencySeconds(s) { this.setGlobal('latency', Math.round(s * this.sampleRate)); }
  stopAll() { this.post({ type: 'stopAll' }); }
  playAll() { this.post({ type: 'playAll' }); }
  clearAll() { this.post({ type: 'clearAll' }); this.peaks.fill(null); }
  calibrate() { this.post({ type: 'calibrate' }); }

  /** Hae kaikkien raitojen ääni ja asetukset (tallennus/vienti). */
  dump() {
    const id = ++this.dumpSeq;
    return new Promise((resolve, reject) => {
      this.dumps.set(id, { resolve, reject, data: null });
      this.post({ type: 'dump', id });
      setTimeout(() => {
        if (this.dumps.has(id)) { this.dumps.delete(id); reject(new Error('Aikakatkaisu')); }
      }, 20000);
    });
  }

  /** Lataa sessio: { sr, master, masterTrack, tracks:[{i,len,phase,l,r,...params}] } */
  load(session) {
    const ratio = this.sampleRate / session.sr;
    const tracks = session.tracks.filter((t) => t.i < MAX_TRACKS).map((t) => {
      if (Math.abs(ratio - 1) < 1e-6) return { ...t, l: t.l.slice(), r: t.r.slice() };
      const len = Math.round(t.len * ratio);
      return {
        ...t, len, phase: Math.round(t.phase * ratio) % len,
        l: resample(t.l, len), r: resample(t.r, len),
      };
    });
    let master = Math.round((session.master || 0) * ratio);
    master -= master % 8;
    const transfer = [];
    for (const t of tracks) transfer.push(t.l.buffer, t.r.buffer);
    this.peaks.fill(null);
    this.post({ type: 'load', master, masterTrack: session.masterTrack, loopBeats: session.loopBeats || 0, tracks }, transfer);
  }

  // --------------------------------------------------------------- viestit
  onMessage(d) {
    switch (d.type) {
      case 'state':
        this.state = d;
        if (d.peaks) for (const k in d.peaks) this.peaks[k] = d.peaks[k];
        this.dispatchEvent(new CustomEvent('state', { detail: d }));
        break;
      case 'alloc': {
        const bufs = [];
        const transfer = [];
        for (let i = 0; i < d.n; i++) {
          const b = { l: new Float32Array(d.len), r: new Float32Array(d.len) };
          bufs.push(b); transfer.push(b.l.buffer, b.r.buffer);
        }
        this.post({ type: 'buffers', track: d.track, len: d.len, bufs }, transfer);
        break;
      }
      case 'cal':
        this.dispatchEvent(new CustomEvent('cal', { detail: d }));
        break;
      case 'notice':
        this.dispatchEvent(new CustomEvent('notice', { detail: d.code }));
        break;
      case 'dumpStart': {
        const job = this.dumps.get(d.id);
        if (!job) break;
        job.data = {
          sr: d.sr, master: d.master, masterTrack: d.masterTrack, loopBeats: d.loopBeats || 0,
          tracks: d.tracks.map((t) => ({ ...t, l: new Float32Array(t.len), r: new Float32Array(t.len) })),
        };
        break;
      }
      case 'dumpChunk': {
        const job = this.dumps.get(d.id);
        if (!job || !job.data) break;
        const t = job.data.tracks.find((x) => x.i === d.track);
        if (t) { t.l.set(d.l, d.pos); t.r.set(d.r, d.pos); }
        break;
      }
      case 'dumpEnd': {
        const job = this.dumps.get(d.id);
        if (!job) break;
        this.dumps.delete(d.id);
        job.resolve(job.data);
        break;
      }
      case 'dumpError': {
        const job = this.dumps.get(d.id);
        if (!job) break;
        this.dumps.delete(d.id);
        job.reject(new Error('Vienti keskeytyi'));
        break;
      }
    }
  }
}

function resample(src, len) {
  const out = new Float32Array(len);
  const step = src.length / len;
  for (let i = 0; i < len; i++) {
    const x = i * step;
    const a = Math.floor(x);
    const f = x - a;
    const s0 = src[a % src.length];
    const s1 = src[(a + 1) % src.length];
    out[i] = s0 + (s1 - s0) * f;
  }
  return out;
}
