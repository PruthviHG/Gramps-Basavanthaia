// Video to Audio: pull the sound track out of a video and save it as WAV or MP3.
import { h } from '../dom.js';
import { workspace, ResultCard } from '../ui.js';
import { bufferChannels, baseName } from '../audio.js';
import { singleFileLoader } from './_common.js';

export default {
  mount(ctx) {
    const result = new ResultCard(ctx, { title: 'Extracted audio' });
    const loader = singleFileLoader(ctx, {
      title: 'Drop a video here, or click to choose',
      hint: 'MP4, MOV, WEBM, MKV … the sound is pulled out right in your browser',
      previewLabel: 'Video',
      preview: false,
      onClear: () => result.clear(),
      onLoad: st => result.show({ channels: bufferChannels(st.buffer), sampleRate: st.buffer.sampleRate, name: baseName(st.file.name) }),
    });
    ctx.root.append(workspace({ title: 'Video to Audio', subtitle: 'Extract the sound from any video. Nothing is uploaded.',
      main: [h('section', { class: 'card stack' }, loader.el), result.el] }));
  },
};
