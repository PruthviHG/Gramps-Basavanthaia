// The marble scene: a marble lands exactly on a lit instrument at every note. draw(t) is a pure function of time, so the live preview
// and the exported video are identical frame for frame.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

export const SHAPES = { lantern: 'Lantern', speaker: 'Speaker', tile: 'Tile', tube: 'Tube', bar: 'Bar', pad: 'Pad' };
const RAINBOW = ['#ff3048', '#ff9a1f', '#ffe83a', '#4cff52', '#24c8ff', '#7a5cff', '#ff8fe0'];
const SIDE_COLOUR = { A: '#ffd23f', B: '#ff74cf' };
const NAMES = 'C C# D D# E F F# G G# A A# B'.split(' ');
const midiOf = (n) => NAMES.indexOf(n.slice(0, -1)) + 12 * (+n.slice(-1) + 1);
const mod = (x, m) => ((x % m) + m) % m;

export function createScene({ canvas, width, height, song, msaa = 4 }) {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: false });
  renderer.setPixelRatio(1); renderer.setSize(width, height, false);
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.92;
  const scene = new THREE.Scene(); scene.background = new THREE.Color('#414c66'); scene.fog = new THREE.Fog('#414c66', 17, 36);
  const pm = new THREE.PMREMGenerator(renderer); const envScene = new RoomEnvironment();
  scene.environment = pm.fromScene(envScene, 0.04).texture; scene.environmentIntensity = 0.24; pm.dispose();
  const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100);
  scene.add(new THREE.HemisphereLight('#c6d2ff', '#3a3c52', 1.15));
  const sun = new THREE.DirectionalLight('#ffc4a0', 2.2); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.radius = 6; sun.shadow.bias = -0.0006;
  Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, near: 1, far: 60 }); scene.add(sun, sun.target);
  const canvasTex = (w, h, paint) => { const c = document.createElement('canvas'); c.width = w; c.height = h; paint(c.getContext('2d')); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t; };

  // ---- path: one closed lap for the whole video, so the end meets the start
  const T = song.seconds, notes = []; let len = 0, count = 0; song.rounds.forEach((r) => { count += r.notes.length; });
  const gapS = Math.min(2.2, Math.max(1.02, (80 - 2.6 * song.rounds.length) / Math.max(1, count))); // short songs get a roomier track, so the loop never curls tightly
  song.rounds.forEach((r, ri) => {
    len += 2.6; const ms = r.notes.map((x) => midiOf(x[1])), lo = Math.min(...ms), hi = Math.max(...ms);
    r.notes.forEach(([t, name], k) => { const p = (midiOf(name) - lo) / Math.max(1, hi - lo); notes.push({ t, s: len, r, ri, k, p, colour: r.colour === 'rainbow' ? RAINBOW[Math.round(p * 6)] : r.colour }); len += gapS; });
  });
  const L = len, R = L / (2 * Math.PI), lobes = Math.max(3, Math.round(L / 17)), M = 6000, pts = [], acc = [0];
  for (let i = 0; i <= M; i++) { const a = 2 * Math.PI * i / M, w = R + 1.7 * Math.sin(a * lobes); pts.push([Math.cos(a) * w, Math.sin(a) * w]); if (i) acc.push(acc[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); }
  const scale = L / acc[M];
  function P(s, off = 0, y = 0) {
    const d = mod(s, L) / scale; let lo = 0, hi = M; while (hi - lo > 1) { const m = (lo + hi) >> 1; acc[m] > d ? hi = m : lo = m; }
    const u = (d - acc[lo]) / (acc[hi] - acc[lo]), x = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * u, z = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * u,
      tx = pts[hi][0] - pts[lo][0], tz = pts[hi][1] - pts[lo][1], n = Math.hypot(tx, tz);
    return new THREE.Vector3(x * scale - tz / n * off, y, z * scale + tx / n * off);
  }
  const Tan = (s) => P(s + 0.3).sub(P(s - 0.3)).normalize();

  // ---- floor
  const floorTex = canvasTex(512, 512, (g) => { g.fillStyle = '#c9cddd'; g.fillRect(0, 0, 512, 512); for (let i = 0; i < 260; i++) { const x = rnd() * 512, y = rnd() * 512, r = 20 + rnd() * 70, gr = g.createRadialGradient(x, y, 0, x, y, r), c = rnd() < 0.5 ? '255,255,255' : '120,128,160'; gr.addColorStop(0, `rgba(${c},.22)`); gr.addColorStop(1, `rgba(${c},0)`); g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r); } });
  floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping; floorTex.repeat.set(9, 9);
  const floorMat = new THREE.MeshStandardMaterial({ color: '#4b5778', map: floorTex, roughness: 0.9, envMapIntensity: 0.2 });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(2 * R + 90, 2 * R + 90), floorMat); floor.rotation.x = -Math.PI / 2; floor.position.y = -3.4; floor.receiveShadow = true; scene.add(floor);

  // ---- rails and pins
  const metal = new THREE.MeshStandardMaterial({ color: '#aab2c8', metalness: 1, roughness: 0.28, envMapIntensity: 1.3 });
  const darkMetal = new THREE.MeshStandardMaterial({ color: '#2b3047', metalness: 0.9, roughness: 0.35 });
  const cast = (o) => { o.castShadow = true; o.receiveShadow = true; return o; };
  for (const off of [-0.62, 0.62, -2.5, -2.75, 2.5, 2.75]) {
    const q = []; for (let i = 0; i < 700; i++) q.push(P(L * i / 700, off, Math.abs(off) > 1 ? -1.3 : -0.55));
    scene.add(cast(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(q, true), 1800, Math.abs(off) > 1 ? 0.028 : 0.04, 5, true), darkMetal)));
  }
  const pinG = new THREE.CylinderGeometry(0.018, 0.018, 0.75, 5), knobG = new THREE.SphereGeometry(0.055, 10, 8), pins = [];
  for (let s = 0; s < L; s += 0.85) for (const side of [-1, 1]) { const g = new THREE.Group(), a = cast(new THREE.Mesh(pinG, darkMetal)), k = cast(new THREE.Mesh(knobG, metal)); a.position.y = -1; k.position.y = -0.6; g.add(a, k); g.position.copy(P(s, side * 2.6)); scene.add(g); pins.push({ g, s }); }

  // ---- instruments
  const symbol = (g, w, h, kind, col) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h); g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 16; g.strokeRect(10, 10, w - 20, h - 20); g.save(); g.translate(w / 2, h / 2); g.beginPath();
    if (kind % 3 === 0) { for (let i = 0; i < 10; i++) { const a = i * Math.PI / 5 - Math.PI / 2, r = i % 2 ? 22 : 52; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); } g.fill(); }
    else if (kind % 3 === 1) { g.arc(0, 0, 46, 0.7, 5.4); g.arc(22, -6, 36, 4.9, 1.3, true); g.fill(); }
    else { g.arc(-18, 30, 20, 0, 7); g.fill(); g.fillRect(-2, -46, 12, 78); g.fillRect(8, -46, 30, 16); }
    g.restore();
  };
  const faces = [0, 1, 2].map((k) => canvasTex(160, 160, (g) => symbol(g, 160, 160, k, '#fff')));
  const mesh = canvasTex(256, 256, (g) => { g.fillStyle = '#8a90a0'; g.fillRect(0, 0, 256, 256); g.fillStyle = '#05060a'; for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) { g.beginPath(); g.arc(x * 30 + (y % 2 ? 22 : 8), y * 28 + 14, 11, 0, 7); g.fill(); } });
  const screw = (g, x, y, z) => { const a = cast(new THREE.Mesh(new THREE.SphereGeometry(0.075, 14, 10), metal)); a.position.set(x, y, z); a.scale.y = 0.55; g.add(a); };
  function build(n) {
    const g = new THREE.Group(), shape = n.r.shape, glow = new THREE.Color(n.colour);
    const body = (extra = {}) => new THREE.MeshPhysicalMaterial({ color: '#15192b', metalness: 0.55, roughness: 0.34, clearcoat: 0.6, clearcoatRoughness: 0.3, emissive: glow, emissiveIntensity: 0, ...extra });
    const lit = []; const add = (geo, m, x = 0, y = 0, z = 0) => { const o = cast(new THREE.Mesh(geo, m)); o.position.set(x, y, z); g.add(o); return o; };
    if (shape === 'lantern') {
      const side = body(), face = body({ color: '#201a08', emissiveMap: faces[n.k % 3] }); lit.push([side, 0.08], [face, 3.2]);
      add(new THREE.BoxGeometry(2.3, 0.56, 0.7), [face, face, face, side, side, side]); screw(g, -0.75, 0.3, 0); screw(g, 0.45, 0.3, 0);
      face.map = null; g.children[0].material = [face, face, side, side, side, side];
      const top = body({ emissiveMap: faces[n.k % 3] }); lit.push([top, 2.6]); const t = add(new THREE.PlaneGeometry(0.62, 0.62), top, 0.8, 0.283, 0); t.rotation.x = -Math.PI / 2;
    } else if (shape === 'speaker') {
      const rim = new THREE.MeshPhysicalMaterial({ color: '#9aa4ba', metalness: 1, roughness: 0.2, emissive: glow, emissiveIntensity: 0 }), cone = body({ color: '#cfd5e4', map: mesh, emissiveMap: mesh }); lit.push([rim, 0.35], [cone, 2.6]);
      const x = (n.k % 2 ? 0.45 : -0.45); add(new THREE.CylinderGeometry(0.56, 0.56, 0.34, 36), [rim, cone, rim], x);
      const r = add(new THREE.TorusGeometry(0.56, 0.055, 10, 40), rim, x, 0.17, 0); r.rotation.x = Math.PI / 2; add(new THREE.BoxGeometry(1.5, 0.05, 0.05), metal, -x * 0.4, -0.14, 0);
    } else if (shape === 'tile') {
      const m = body(); lit.push([m, 1.7]); add(new RoundedBoxGeometry(1.95, 0.2, 0.76, 3, 0.07), m); screw(g, -0.72, 0.12, 0); screw(g, 0.72, 0.12, 0);
      add(new THREE.BoxGeometry(0.08, 0.3, 0.6), metal, -0.6, -0.25, 0); add(new THREE.BoxGeometry(0.08, 0.3, 0.6), metal, 0.6, -0.25, 0);
    } else if (shape === 'tube') {
      const m = body(); lit.push([m, 1.6]); const c = add(new THREE.CylinderGeometry(0.33, 0.33, 1.85, 28), m); c.rotation.z = Math.PI / 2;
      for (const x of [-0.95, -0.6, 0.6, 0.95]) { const r = add(new THREE.TorusGeometry(0.335, 0.04, 8, 30), metal, x, 0, 0); r.rotation.y = Math.PI / 2; }
    } else if (shape === 'bar') {
      const w = 2.5 - 1.2 * n.p, m = body({ color: glow.clone().multiplyScalar(0.22) }); lit.push([m, 1.5]); add(new RoundedBoxGeometry(w, 0.24, 0.62, 3, 0.1), m);
      screw(g, -w * 0.34, 0.13, 0); screw(g, w * 0.34, 0.13, 0); add(new THREE.BoxGeometry(w * 0.9, 0.04, 0.04), metal, 0, -0.22, 0);
    } else {
      const m = body({ color: glow.clone().multiplyScalar(0.12) }); lit.push([m, 1.5]); add(new RoundedBoxGeometry(1.35, 0.3, 0.74, 4, 0.12), m);
      const f = add(new THREE.TorusGeometry(0.62, 0.035, 8, 4), metal, 0, -0.1, 0); f.rotation.set(Math.PI / 2, 0, Math.PI / 4); f.scale.set(1.55, 0.85, 1); screw(g, 0, 0.17, 0);
    }
    return { g, lit };
  }
  notes.forEach((n, i) => {
    const { g, lit } = build(n); n.g = g; n.lit = lit; n.off = 0.42 * Math.sin(i * 1.7) + 0.18 * Math.sin(i * 0.6);
    const t = Tan(n.s); n.yaw = Math.atan2(t.x, t.z); g.rotation.order = 'YXZ'; g.rotation.y = n.yaw; g.position.copy(P(n.s, 0, 0)); n.tilt = 0.07 * Math.sin(i * 2.1); scene.add(g);
  });

  // ---- marbles
  const swirl = (base, streaks) => canvasTex(512, 256, (g) => { g.fillStyle = base; g.fillRect(0, 0, 512, 256); for (let i = 0; i < 26; i++) { g.strokeStyle = streaks[i % streaks.length]; g.lineWidth = 3 + rnd() * 16; g.globalAlpha = 0.75; const y = rnd() * 256; g.beginPath(); g.moveTo(0, y); g.bezierCurveTo(140, y + 120 * (rnd() - 0.5), 330, y + 160 * (rnd() - 0.5), 512, y); g.stroke(); } });
  const marble = (tex) => { const b = cast(new THREE.Mesh(new THREE.SphereGeometry(0.37, 48, 32), new THREE.MeshPhysicalMaterial({ map: tex, roughness: 0.03, clearcoat: 1, clearcoatRoughness: 0.02, metalness: 0.45, envMapIntensity: 0.9, emissive: '#fff', emissiveMap: tex, emissiveIntensity: 0.04 }))); scene.add(b); return b; };
  const balls = [marble(swirl('#7a0714', ['#ff3b2f', '#1c0004', '#ffb04a', '#3a0208', '#0d5a3a'])), marble(swirl('#06315e', ['#28b4ff', '#7cf0ff', '#eaffff', '#02132b']))];
  const lights = [0, 1, 2, 3].map(() => { const l = new THREE.PointLight('#fff', 0, 7, 1.5); scene.add(l); return l; });

  // ---- motion: the marble lands exactly on every note
  const N = notes.length;
  function state(t) {
    const lap = Math.floor(t / T), x = t - lap * T; let lo = -1, hi = N; while (hi - lo > 1) { const m = (lo + hi) >> 1; notes[m].t <= x ? lo = m : hi = m; }
    const a = notes[mod(lo, N)], b = notes[mod(lo + 1, N)], ta = a.t - (lo < 0 ? T : 0), tb = b.t + (lo + 1 >= N ? T : 0), sa = a.s - (lo < 0 ? L : 0), sb = b.s + (lo + 1 >= N ? L : 0), dt = tb - ta, u = (x - ta) / dt;
    return { s: lap * L + sa + (sb - sa) * u, off: a.off + (b.off - a.off) * u, y: 0.66 + Math.min(1.9, 2.6 * dt * dt + 0.3) * 4 * u * (1 - u) };
  }
  const smooth = (t) => { let s = 0, w = 0; for (let i = -10; i <= 10; i++) { const k = 11 - Math.abs(i); s += state(t + i * 0.09).s * k; w += k; } return s / w; };

  const rt = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples: msaa });
  const composer = new EffectComposer(renderer, rt); composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(width / 2, height / 2), 0.42, 0.4, 0.92); composer.addPass(bloom); composer.addPass(new OutputPass());
  const bgs = ['#414c66', '#345a6c', '#4a4264', '#39497a', '#4b4460', '#3f4a70'].map((c) => new THREE.Color(c));
  const up = new THREE.Vector3(0, 1, 0), sunOff = new THREE.Vector3(-11, 9, 7);
  let info = { cur: 0, since: 0, end: false };

  function draw(t) {
    const end = t > T - 0.4; let cur = 0; song.rounds.forEach((r, i) => { if (!end && t >= r.start - 0.15) cur = i; });
    const r = song.rounds[cur], since = end ? -1 : t - r.start + 0.15, prev = bgs[cur ? mod(cur - 1, bgs.length) : 0], bg = prev.clone().lerp(bgs[cur % bgs.length], Math.min(1, since / 0.8));
    if (t > T - 1.2) bg.copy(bgs[5]).lerp(bgs[0], Math.min(1, (t - T + 1.2) / 0.8));
    scene.background.copy(bg); scene.fog.color.copy(bg); floorMat.color.copy(bg).multiplyScalar(1.95);
    const sc = smooth(t), tar = P(sc + 0.9), head = Tan(sc - 3).add(Tan(sc)).add(Tan(sc + 3)).add(Tan(sc + 6)).normalize();
    head.applyAxisAngle(up, 0.28 + 0.16 * Math.sin(2 * Math.PI * t * 4 / T));
    camera.position.copy(tar).addScaledVector(head, -5.6); camera.position.y = 12.6 + 0.7 * Math.sin(2 * Math.PI * t * 6 / T); camera.lookAt(tar);
    sun.target.position.copy(tar); sun.position.copy(tar).add(sunOff);
    const near = (s) => Math.abs(mod(s - sc + L / 2, L) - L / 2) < 24; for (const p of pins) p.g.visible = near(p.s);
    for (const l of lights) l.intensity = 0; const hits = [];
    for (const n of notes) {
      const vis = near(n.s); n.g.visible = vis; if (!vis) continue;
      const d = mod(t - n.t, T), e = d < 1.6 ? Math.exp(-d * 3) : 0;
      for (const [m, k] of n.lit) m.emissiveIntensity = k * e;
      n.g.position.y = -0.22 * Math.exp(-d * 7) * (d < 1 ? 1 : 0); n.g.rotation.z = n.tilt + (d < 1 ? 0.16 * Math.exp(-d * 6) * Math.sin(d * 24) : 0);
      if (e > 0.05) hits.push([e, n]);
    }
    hits.sort((a, b) => b[0] - a[0]).slice(0, 4).forEach(([e, n], i) => { lights[i].color.set(n.colour); lights[i].position.copy(P(n.s, 0, 0.75)); lights[i].intensity = 4.5 * e; });
    const q = state(t); balls[0].position.copy(P(q.s, q.off, q.y)); const roll = (m) => q.s * 2 * Math.PI * Math.round(m * L / (2 * Math.PI)) / L; balls[0].rotation.set(roll(2.2), roll(0.4), 0);
    balls[1].visible = r.balls === 2 && !end; if (balls[1].visible) { balls[1].position.copy(P(q.s, -q.off - 0.9 * Math.sign(q.off || 1), q.y + 0.15 * Math.sin(t * 5))); balls[1].rotation.set(roll(2.2), -roll(0.4), 0); }
    info = { cur, since, end };
    composer.render();
    return info;
  }
  function resize(w, h) { renderer.setSize(w, h, false); composer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); bloom.resolution.set(w / 2, h / 2); }
  function dispose() { composer.dispose(); rt.dispose(); scene.traverse((o) => { o.geometry?.dispose?.(); const ms = o.material; if (ms) (Array.isArray(ms) ? ms : [ms]).forEach((m) => m.dispose?.()); }); renderer.dispose(); renderer.forceContextLoss(); }
  return { draw, resize, dispose, duration: T, rounds: song.rounds };
}
