// Music Video: the whole studio is one page (/mv/) shown here, so it keeps its own fast, full-height layout.
import { h } from '../dom.js';

export default {
  mount(ctx) {
    const frame = h('iframe', { class: 'mv-embed', src: '/mv/', title: 'Music Video studio', allow: 'autoplay; fullscreen' });
    ctx.root.append(frame);
  },
};
