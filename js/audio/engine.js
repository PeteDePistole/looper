// Pääsäikeen puoli äänimoottorista: AudioContext, sisääntulo, viestit workletille.

export const ST = { EMPTY: 0, REC: 1, CLOSING: 2, PLAY: 3, DUB: 4, STOP: 5 };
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
    this.state = null;
    this.peaks = new Array(MAX_TRACKS).fill(null);
    this.dumps = new Map();
    this.dumpSeq = 0;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 48000; }

  /** Käynnistä ääni. Kutsuttava käyttäjän eleestä (iOS). */
  async start({ mic = true } = {}) {
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* ei tukea */ }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;
    const resumed = ctx.resume();
    ctx.addEventListener('statechange', () => this.dispatchEvent(new CustomEvent('inputstate')));

    let micError = null;
    if (mic) {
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
    if (this.micSource) this.micSource.connect(this.inputBus);

    await resumed;
    return { micError };
  }

  /**
   * Avaa äänen sisääntulo. deviceId valitsee laitteen (esim. USB-C-syntikka);
   * ilman sitä käytetään järjestelmän oletusta.
   */
  async openMic(deviceId = this.preferredDevice) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Selain ei tue äänen sisääntuloa');
    }
    const base = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
    };
    // iOS sallii vain yhden kaappauksen kerrallaan: jos vanha virta on vielä
    // auki, uusi laite voi jäädä mykäksi. Suljetaan vanha ensin.
    this.closeMic();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { ...base, deviceId: { exact: deviceId } } : base,
      });
    } catch (e) {
      // valittu laite puuttuu (irrotettu tai tunniste vaihtunut): oletuslaite
      if (!deviceId || e.name === 'NotAllowedError') throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
    this.micStream = stream;
    this.inputLost = false;
    this.micSource = this.ctx.createMediaStreamSource(stream);
    if (this.inputBus) this.micSource.connect(this.inputBus);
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
    // Äänireitin vaihto (USB-laite) voi keskeyttää AudioContextin iOS:ssä.
    if (this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch { /* vaatii kosketuksen */ } }
    this.dispatchEvent(new CustomEvent('input', { detail: { label: this.inputLabel, id: this.inputDeviceId } }));
    return this.inputLabel;
  }

  closeMic() {
    if (this.micSource) { try { this.micSource.disconnect(); } catch { /* */ } }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => { t.onended = null; t.onmute = null; t.onunmute = null; t.stop(); });
    }
    this.micSource = null;
    this.micStream = null;
  }

  /** Vianetsintätiedot: sisääntulon ja AudioContextin tila. */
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
