// Pieni harjoitussyntikka: toimii sisääntulona, kun oikeaa syntikkaa ei ole kytketty.
// Ääni kulkee looperin sisääntuloon kuin USB-syntikan ääni.

const SCALE = [0, 3, 5, 7, 10, 12, 15, 17]; // molli-pentatoninen

export class DemoSynth {
  constructor(ctx, dest) {
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.out.gain.value = 0.5;
    this.out.connect(dest);
    this.voices = new Map();
    this.root = 57; // A3
  }

  noteFreq(i) { return 440 * Math.pow(2, (this.root + SCALE[i % SCALE.length] - 69) / 12); }

  on(id, i) {
    this.off(id);
    const ctx = this.ctx, t = ctx.currentTime, f = this.noteFreq(i);
    const g = ctx.createGain();
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 6;
    lp.frequency.setValueAtTime(f * 10, t);
    lp.frequency.exponentialRampToValueAtTime(f * 2.2, t + 0.35);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.35, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.18, t + 0.3);
    const oscs = [-7, 7].map((det) => {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      o.detune.value = det;
      o.connect(lp);
      o.start(t);
      return o;
    });
    lp.connect(g);
    g.connect(this.out);
    this.voices.set(id, { g, oscs });
  }

  off(id) {
    const v = this.voices.get(id);
    if (!v) return;
    this.voices.delete(id);
    const t = this.ctx.currentTime;
    v.g.gain.cancelScheduledValues(t);
    v.g.gain.setValueAtTime(v.g.gain.value, t);
    v.g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    for (const o of v.oscs) o.stop(t + 0.3);
  }
}
