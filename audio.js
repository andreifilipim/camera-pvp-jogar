// Efeitos sonoros gerados na hora com Web Audio (sem arquivos de áudio).
let ctx = null;
let noiseBuf = null;

export function unlockAudio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (ctx.state === 'suspended') ctx.resume();
}

function noise(duration, freq, gain, type = 'lowpass') {
  if (!ctx) return;
  const t = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  f.frequency.exponentialRampToValueAtTime(Math.max(60, freq * 0.15), t + duration);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + duration);
  src.connect(f).connect(g).connect(ctx.destination);
  src.start(t);
  src.stop(t + duration);
}

function tone(freq, duration, gain, type = 'sine', endFreq) {
  if (!ctx) return;
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + duration);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + duration);
}

export const sfx = {
  shot() { noise(0.22, 4000, 0.9); tone(140, 0.12, 0.5, 'triangle', 50); },
  enemyShot() { noise(0.15, 1500, 0.25, 'bandpass'); },
  hit() { tone(1800, 0.06, 0.35, 'square'); },
  headshot() { tone(1800, 0.05, 0.3, 'square'); setTimeout(() => tone(2600, 0.15, 0.3, 'sine'), 50); },
  kill() { tone(880, 0.12, 0.3, 'triangle'); setTimeout(() => tone(1320, 0.25, 0.3, 'triangle'), 110); },
  damaged() { tone(120, 0.25, 0.7, 'sawtooth', 40); noise(0.2, 800, 0.4); },
  empty() { tone(900, 0.03, 0.2, 'square'); },
  reload() { tone(500, 0.04, 0.25, 'square'); setTimeout(() => tone(700, 0.05, 0.25, 'square'), 180); },
  beep(high) { tone(high ? 1200 : 700, 0.15, 0.3, 'sine'); },
};
