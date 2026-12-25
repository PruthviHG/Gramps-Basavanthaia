// Speech-to-text worker (Whisper via transformers.js, loaded from a CDN on first use;
// model files are downloaded once and cached by the browser).
//
//   main -> worker : { type:'run', model, language, device, audio: Float32Array (16 kHz mono) }
//   worker -> main : { type:'status', text } | { type:'download', file, loaded, total, status }
//                    { type:'loaded' } | { type:'words', words:[{t,s,e}], done, total }
//                    { type:'done' } | { type:'error', message }
const LIB_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const SR = 16000;

let lib = null;
let pipe = null;
let pipeKey = '';

const post = m => self.postMessage(m);

async function getLib() {
  if (!lib) {
    try { lib = await import(LIB_URL); }
    catch (e) { throw new Error('Could not load the speech engine. Please check your internet connection (it is needed the first time).'); }
    lib.env.allowLocalModels = false;
    lib.env.useBrowserCache = true;
    try { if (self.crossOriginIsolated) lib.env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(4, self.navigator.hardwareConcurrency || 2)); } catch { /* optional speed-up */ }
  }
  return lib;
}

async function getPipe(model, device) {
  const key = `${model}|${device}`;
  if (pipe && pipeKey === key) return pipe;
  const { pipeline } = await getLib();
  const progress_callback = p => {
    if (p && p.file && (p.status === 'progress' || p.status === 'initiate' || p.status === 'done')) {
      post({ type: 'download', file: p.file, loaded: p.loaded, total: p.total, status: p.status });
    }
  };
  const make = opts => pipeline('automatic-speech-recognition', model, { progress_callback, ...opts });
  try {
    if (device === 'webgpu') {
      try { pipe = await make({ device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }); }
      catch (e) { post({ type: 'status', text: 'GPU not available here — using the CPU instead…' }); pipe = await make({ device: 'wasm' }); }
    } else {
      try { pipe = await make({ device: 'wasm' }); }
      catch (e) { post({ type: 'status', text: 'Trying the full-precision model…' }); pipe = await make({ device: 'wasm', dtype: 'fp32' }); }
    }
  } catch (e) {
    throw new Error(`Could not load the speech model. Check your internet connection and try again. (${e && e.message ? e.message : e})`);
  }
  pipeKey = key;
  return pipe;
}

/** Cut points (sample indices) at quiet moments so a segment never ends mid-word and stays under 30 s. */
function planCuts(a) {
  const MAX = 28 * SR, MIN = 18 * SR, hop = Math.round(SR * 0.02), win = Math.round(SR * 0.1);
  const cuts = [0];
  let pos = 0;
  while (a.length - pos > MAX + SR) {
    let bestPos = pos + MAX, best = Infinity;
    for (let p = pos + MIN; p <= pos + MAX - win; p += hop) {
      let e = 0;
      for (let i = 0; i < win; i += 4) e += a[p + i] * a[p + i];
      if (e < best) { best = e; bestPos = p + (win >> 1); }
    }
    cuts.push(bestPos);
    pos = bestPos;
  }
  cuts.push(a.length);
  return cuts;
}

function rms(a) {
  let e = 0;
  const step = Math.max(1, Math.floor(a.length / 8000));
  let n = 0;
  for (let i = 0; i < a.length; i += step) { e += a[i] * a[i]; n++; }
  return Math.sqrt(e / Math.max(1, n));
}

async function run({ model, language, device, audio }) {
  post({ type: 'status', text: 'Loading the speech model…' });
  let asr = await getPipe(model, device);
  post({ type: 'loaded' });

  const cuts = planCuts(audio);
  const total = cuts.length - 1;
  const englishOnly = /\.en(_|$)/.test(model);

  for (let i = 0; i < total; i++) {
    const seg = audio.slice(cuts[i], cuts[i + 1]);
    const offset = cuts[i] / SR;
    if (rms(seg) < 0.0012) { post({ type: 'words', words: [], done: i + 1, total }); continue; }   // silence: skip (avoids made-up text)
    const opts = { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, task: 'transcribe' };
    if (!englishOnly && language && language !== 'auto') opts.language = language;
    let out;
    try { out = await asr(seg, opts); }
    catch (e) {
      if (!pipeKey.endsWith('|webgpu')) throw e;          // GPU failed mid-run: continue on the CPU
      post({ type: 'status', text: 'GPU did not work here — continuing on the CPU…' });
      pipe = null; pipeKey = '';
      asr = await getPipe(model, 'wasm');
      out = await asr(seg, opts);
    }
    const words = (out.chunks || [])
      .map(c => {
        const s = (c.timestamp && c.timestamp[0] != null ? c.timestamp[0] : 0) + offset;
        const e = (c.timestamp && c.timestamp[1] != null ? c.timestamp[1] : (c.timestamp ? c.timestamp[0] : 0) + 0.3) + offset;
        return { t: String(c.text || '').trim(), s, e: Math.max(e, s) };
      })
      .filter(w => w.t);
    post({ type: 'words', words, done: i + 1, total });
  }
  post({ type: 'done' });
}

self.onmessage = async ev => {
  const m = ev.data;
  if (m.type !== 'run') return;
  try { await run(m); }
  catch (e) { post({ type: 'error', message: String((e && e.message) || e) }); }
};
