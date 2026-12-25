// Text translation worker (M2M100, 100 languages, MIT licence) via transformers.js from a CDN.
//   main -> worker : { type:'run', src, tgt, texts:[string] }
//   worker -> main : { type:'status', text } | { type:'download', file, loaded, total, status } | { type:'loaded' }
//                    { type:'item', i, text, done, total } | { type:'done' } | { type:'error', message }
const LIB_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const MODEL = 'Xenova/m2m100_418M';
let lib = null, pipe = null;
const post = m => self.postMessage(m);

async function getPipe() {
  if (pipe) return pipe;
  try { lib = await import(LIB_URL); } catch { throw new Error('Could not load the translation engine. Please check your internet connection (it is needed the first time).'); }
  lib.env.allowLocalModels = false; lib.env.useBrowserCache = true;
  try { if (self.crossOriginIsolated) lib.env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(4, self.navigator.hardwareConcurrency || 2)); } catch { /* optional */ }
  const progress_callback = p => { if (p && p.file && ['progress', 'initiate', 'done'].includes(p.status)) post({ type: 'download', file: p.file, loaded: p.loaded, total: p.total, status: p.status }); };
  try { pipe = await lib.pipeline('translation', MODEL, { progress_callback, dtype: 'q8', device: 'wasm' }); }
  catch (e) { throw new Error(`Could not load the translation model. Check your internet connection and try again. (${e && e.message ? e.message : e})`); }
  return pipe;
}

self.onmessage = async ev => {
  const m = ev.data;
  if (m.type !== 'run') return;
  try {
    post({ type: 'status', text: 'Loading the translation model…' });
    const t = await getPipe();
    post({ type: 'loaded' });
    for (let i = 0; i < m.texts.length; i++) {
      const src = m.texts[i];
      let text = '';
      if (src.trim()) {
        const out = await t(src, { src_lang: m.src, tgt_lang: m.tgt, max_new_tokens: Math.min(512, Math.max(48, src.length * 3)), num_beams: 4 });
        text = String((Array.isArray(out) ? out[0] : out).translation_text || '').trim();
      }
      post({ type: 'item', i, text, done: i + 1, total: m.texts.length });
    }
    post({ type: 'done' });
  } catch (e) { post({ type: 'error', message: String((e && e.message) || e) }); }
};
