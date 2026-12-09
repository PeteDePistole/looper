// WAV-koodaus (32-bit float tai 24-bit PCM) ja miksauksen/stemien renderöinti tallennetusta sessiosta.

/**
 * bits = 32: IEEE float, täsmälleen sama tarkkuus kuin äänimoottorissa (häviötön,
 * myös yli 0 dBFS:n huiput säilyvät). bits = 24: PCM, yhteensopivin vaihtoehto.
 */
export function encodeWav(channels, sampleRate, bits = 32) {
  return bits === 32 ? encodeFloat(channels, sampleRate) : encodePcm24(channels, sampleRate);
}

function encodeFloat(channels, sampleRate) {
  const nCh = channels.length;
  const len = channels[0].length;
  const dataSize = len * nCh * 4;
  // RIFF + fmt (18 tavua, cbSize 0) + fact + data
  const head = 12 + 8 + 18 + 12 + 8;
  const buf = new ArrayBuffer(head + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, head - 8 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 18, true);
  v.setUint16(20, 3, true);                       // WAVE_FORMAT_IEEE_FLOAT
  v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nCh * 4, true);
  v.setUint16(32, nCh * 4, true);
  v.setUint16(34, 32, true);
  v.setUint16(36, 0, true);                       // cbSize
  str(38, 'fact'); v.setUint32(42, 4, true); v.setUint32(46, len, true);
  str(50, 'data'); v.setUint32(54, dataSize, true);
  // Otsake on 58 tavua (ei jaollinen neljällä), joten kirjoitetaan DataView'llä.
  let o = head;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nCh; c++) { v.setFloat32(o, channels[c][i], true); o += 4; }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function encodePcm24(channels, sampleRate) {
  const nCh = channels.length;
  const len = channels[0].length;
  const bytesPerSample = 3;
  const dataSize = len * nCh * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * nCh * bytesPerSample, true);
  v.setUint16(32, nCh * bytesPerSample, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, dataSize, true);
  const bytes = new Uint8Array(buf);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nCh; c++) {
      let x = channels[c][i];
      x = x > 1 ? 1 : x < -1 ? -1 : x;
      const s = Math.round(x * 8388607);
      bytes[o++] = s & 0xff;
      bytes[o++] = (s >> 8) & 0xff;
      bytes[o++] = (s >> 16) & 0xff;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };

/** Viennin pituus: tahdissa olevien raitojen pienin yhteinen jakso (max ~2 min). */
export function exportLength(session) {
  const tracks = session.tracks;
  if (!tracks.length) return 0;
  const maxLen = Math.max(...tracks.map((t) => t.len));
  const cap = Math.max(maxLen, Math.round(120 * session.sr));
  const u = session.master ? session.master / 8 : 0;
  if (!u || !Number.isInteger(u)) return maxLen;
  let lcmK = 1;
  for (const t of tracks) {
    const k = t.len / u;
    if (!Number.isInteger(k)) continue;
    lcmK = (lcmK * k) / gcd(lcmK, k);
    if (lcmK * u > cap) return maxLen;
  }
  return Math.max(maxLen, lcmK * u);
}

function softClip(x) {
  const a = Math.abs(x);
  if (a <= 0.8) return x;
  const y = 0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2);
  return x < 0 ? -y : y;
}

/** Renderöi raidat tasattuna niin, että master-raidan alku on viennin alku. */
export function renderSession(session, { masterVol = 0.9 } = {}) {
  const N = exportLength(session);
  const tracks = session.tracks;
  const ref = tracks.find((t) => t.i === session.masterTrack)
    || tracks.reduce((a, b) => (b.len > a.len ? b : a), tracks[0]);
  const anySolo = tracks.some((t) => t.solo);
  const mixL = new Float32Array(N), mixR = new Float32Array(N);
  const stems = [];
  for (const t of tracks) {
    const sl = new Float32Array(N), sr = new Float32Array(N);
    const gl = (t.pan > 0 ? 1 - t.pan : 1) * t.vol;
    const gr = (t.pan < 0 ? 1 + t.pan : 1) * t.vol;
    const L = t.len;
    let idx = ((t.phase - ref.phase) % L + L) % L;
    for (let n = 0; n < N; n++, idx++) {
      if (idx >= L) idx -= L;
      sl[n] = t.l[idx] * gl;
      sr[n] = t.r[idx] * gr;
    }
    const audible = !t.mute && (!anySolo || t.solo);
    if (audible) for (let n = 0; n < N; n++) { mixL[n] += sl[n]; mixR[n] += sr[n]; }
    stems.push({ i: t.i, l: sl, r: sr });
  }
  for (let n = 0; n < N; n++) {
    mixL[n] = softClip(mixL[n] * masterVol);
    mixR[n] = softClip(mixR[n] * masterVol);
  }
  return { length: N, mix: [mixL, mixR], stems };
}
