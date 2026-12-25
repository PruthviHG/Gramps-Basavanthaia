// Voice effects and character presets. Effects run in the browser (Web Audio), nothing is uploaded.

export const FX = [
  { id: 'none', label: 'None (clean)' },
  { id: 'telephone', label: 'Telephone' },
  { id: 'walkie', label: 'Walkie-talkie' },
  { id: 'megaphone', label: 'Megaphone' },
  { id: 'radio', label: 'Old radio' },
  { id: 'robot', label: 'Robot' },
  { id: 'rock', label: 'Rock (gritty)' },
  { id: 'trailer', label: 'Movie trailer (deep)' },
  { id: 'underwater', label: 'Muffled / underwater' },
  { id: 'smallspeaker', label: 'Small speaker' },
];


function curve(drive, n = 1024) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(x * drive) / Math.tanh(drive); }
  return c;
}

/** Returns a new AudioBuffer with the effect applied (same length). */
export async function applyFx(buffer, id) {
  if (!id || id === 'none' || !FX.some(f => f.id === id)) return buffer;
  const sr = buffer.sampleRate, len = buffer.length;
  const oc = new OfflineAudioContext(1, len, sr);
  const src = oc.createBufferSource();
  const mono = oc.createBuffer(1, len, sr); mono.copyToChannel(buffer.getChannelData(0), 0);
  src.buffer = mono;
  let node = src;
  const chain = n => { node.connect(n); node = n; return n; };
  const filt = (type, f, q = 0.707, gain = 0) => { const b = oc.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; b.gain.value = gain; return chain(b); };
  const shaper = drive => { const s = oc.createWaveShaper(); s.curve = curve(drive); s.oversample = '2x'; return chain(s); };
  const gain = g => { const n = oc.createGain(); n.gain.value = g; return chain(n); };
  const noise = (level, hp = 0) => {
    const nb = oc.createBuffer(1, len, sr), d = nb.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1);
    const ns = oc.createBufferSource(); ns.buffer = nb;
    const g = oc.createGain(); g.gain.value = level;
    let last = ns;
    if (hp) { const f = oc.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = hp; ns.connect(f); last = f; }
    last.connect(g); g.connect(oc.destination); ns.start();
  };
  const comp = (thr = -24, ratio = 6) => { const c = oc.createDynamicsCompressor(); c.threshold.value = thr; c.ratio.value = ratio; c.attack.value = 0.003; c.release.value = 0.12; return chain(c); };

  switch (id) {
    case 'telephone': filt('highpass', 380, 0.9); filt('highpass', 380, 0.9); filt('lowpass', 3200, 0.9); filt('lowpass', 3200, 0.9); shaper(1.8); gain(1.1); noise(0.004, 1500); break;
    case 'walkie': filt('highpass', 520, 1); filt('lowpass', 2700, 1); filt('peaking', 1800, 1.2, 6); shaper(5); comp(-30, 10); gain(0.8); noise(0.02, 800); break;
    case 'megaphone': filt('highpass', 600, 0.9); filt('lowpass', 4200, 0.9); filt('peaking', 1500, 1, 7); shaper(4); comp(-26, 8); gain(0.85); break;
    case 'radio': filt('highpass', 260, 0.8); filt('lowpass', 4800, 0.8); shaper(2.5); comp(-26, 5); noise(0.012, 400); break;
    case 'robot': {
      const mod = oc.createGain(); mod.gain.value = 0;
      const osc = oc.createOscillator(); osc.type = 'sine'; osc.frequency.value = 60;
      const depth = oc.createGain(); depth.gain.value = 1; osc.connect(depth); depth.connect(mod.gain); osc.start();
      node.connect(mod); node = mod;
      const d = oc.createDelay(0.05); d.delayTime.value = 0.008; const fb = oc.createGain(); fb.gain.value = 0.45;
      const sum = oc.createGain(); node.connect(sum); node.connect(d); d.connect(fb); fb.connect(d); d.connect(sum); node = sum;
      filt('highpass', 120); gain(1.4); break;
    }
    case 'rock': filt('lowshelf', 180, 0.7, 5); shaper(6); filt('peaking', 2800, 0.9, 5); filt('lowpass', 7500, 0.7); comp(-24, 4); gain(0.8); break;
    case 'trailer': filt('lowshelf', 220, 0.7, 9); filt('peaking', 90, 1, 4); filt('highshelf', 6000, 0.7, -4); comp(-22, 5); gain(1.1); break;
    case 'underwater': filt('lowpass', 900, 1.2); filt('lowpass', 900, 1.2); gain(1.8); break;
    case 'smallspeaker': filt('highpass', 650, 0.9); filt('lowpass', 6000, 0.7); filt('peaking', 1400, 1, 4); gain(1.2); break;
    default: break;
  }
  node.connect(oc.destination);
  src.start();
  const out = await oc.startRendering();
  // keep peaks under control
  const d = out.getChannelData(0); let pk = 0;
  for (let i = 0; i < d.length; i += 3) { const a = Math.abs(d[i]); if (a > pk) pk = a; }
  if (pk > 0.98) { const g = 0.95 / pk; for (let i = 0; i < d.length; i++) d[i] *= g; }
  return out;
}
