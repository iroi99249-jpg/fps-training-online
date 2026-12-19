// Procedural gunshot sound, as in v0.1. Positional/remote sounds come in
// PHASE 5.

export function createAudio() {
  let ac = null;
  let masterVolume = 1;
  let nb = null;

  function init() {
    if (ac) return;
    try {
      ac = new (window.AudioContext || window.webkitAudioContext)();
      nb = ac.createBuffer(1, ac.sampleRate * 0.15, ac.sampleRate);
      const d = nb.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 3);
      }
    } catch (e) {
      ac = null;
    }
  }

  function shot(volume = 0.3) {
    if (!ac) return;
    const s = ac.createBufferSource();
    s.buffer = nb;
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 1800;
    const g = ac.createGain();
    g.gain.value = volume * masterVolume;
    s.connect(f); f.connect(g); g.connect(ac.destination);
    s.start();
  }

  return { init, shot, setVolume(v) { masterVolume = Math.max(0, Math.min(1, v)); } };
}
