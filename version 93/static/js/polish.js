// "Studio polish" for finished voice audio: clean the low end, even out the loudness, deliver at 48 kHz.
import { highpass, normalizeLoudness } from './clean.js';
import { resampleChannels } from './codecs.js';
import { biquad } from './musicmix.js';

export async function polishVoice(channels, sampleRate, { target = -14 } = {}) {
  let ch = channels.map(c => highpass(Float32Array.from(c), sampleRate, 70));
  // tone: a measured ElevenLabs read had less 300-1000 Hz body and more presence and air than ours
  ch = ch.map(c => biquad(biquad(biquad(c, 'peak', 420, 0.8, -2.0, sampleRate), 'peak', 3400, 0.8, 2.0, sampleRate), 'peak', Math.min(8500, sampleRate * 0.36), 0.7, 3.0, sampleRate));
  ch = normalizeLoudness(ch, sampleRate, target, -1.5).channels;
  if (Math.round(sampleRate) !== 48000) ch = await resampleChannels(ch, sampleRate, 48000);
  return { channels: ch, sampleRate: 48000 };
}
