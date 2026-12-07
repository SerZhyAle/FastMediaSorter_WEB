import { log } from '../data/log.js';

// Read aloud session for PDF, EPUB and text (F086, MEDIA-VIEWER 1.2 rule 8.6):
// uses Web Speech API restricted to explicitly selected local voices (localService === true),
// exposes a visible-disabled reason when no local voice is available, and releases speech on exit.

export function listLocalVoices(synth = globalThis.speechSynthesis) {
  if (!synth || typeof synth.getVoices !== 'function') return [];
  try {
    return (synth.getVoices() ?? []).filter((voice) => voice && voice.localService === true);
  } catch (error) {
    log.info(`local voice list unavailable (${error && error.name})`);
    return [];
  }
}

export function splitSpeechChunks(text, maxChars = 240) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!clean) return [];
  const chunks = [];
  let cursor = 0;
  while (cursor < clean.length) {
    if (cursor + maxChars >= clean.length) {
      chunks.push(clean.slice(cursor));
      break;
    }
    const windowText = clean.slice(cursor, cursor + maxChars);
    let cut = Math.max(windowText.lastIndexOf('. '), windowText.lastIndexOf('! '), windowText.lastIndexOf('? '));
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = windowText.lastIndexOf(' ');
    }
    if (cut <= 0) cut = maxChars;
    else cut += 1;
    chunks.push(clean.slice(cursor, cursor + cut).trim());
    cursor += cut;
  }
  return chunks.filter(Boolean);
}

export function createReadAloud({
  synth = globalThis.speechSynthesis,
  Utterance = globalThis.SpeechSynthesisUtterance,
  language = 'en',
  onStateChange = () => {},
} = {}) {
  let speaking = false;
  let selectedVoiceUri = null;
  let rate = 1;
  let sessionToken = 0;
  let voices = [];

  function refreshVoices() {
    voices = listLocalVoices(synth);
    if (voices.length === 0) {
      selectedVoiceUri = null;
      return;
    }
    if (selectedVoiceUri && voices.some((v) => v.voiceURI === selectedVoiceUri)) {
      return;
    }
    const langPrefix = String(language || 'en').toLowerCase().slice(0, 2);
    const matching = voices.find((v) => String(v.lang || '').toLowerCase().startsWith(langPrefix));
    selectedVoiceUri = (matching ?? voices[0]).voiceURI;
  }

  refreshVoices();

  function onVoicesChanged() {
    refreshVoices();
    onStateChange(getState());
  }

  if (synth && typeof synth.addEventListener === 'function') {
    synth.addEventListener('voiceschanged', onVoicesChanged);
  }

  function hasApi() {
    return Boolean(synth && typeof synth.speak === 'function' && typeof synth.cancel === 'function' && typeof Utterance === 'function');
  }

  function getState() {
    refreshVoices();
    const available = hasApi() && voices.length > 0;
    return {
      available,
      reasonKey: available ? null : 'readAloudUnavailable',
      speaking,
      voices,
      selectedVoiceUri,
      rate,
    };
  }

  function stop() {
    sessionToken += 1;
    const wasSpeaking = speaking;
    speaking = false;
    if (synth && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
      } catch (error) {
        log.info(`speech cancel skipped (${error && error.name})`);
      }
    }
    if (wasSpeaking) onStateChange(getState());
  }

  function speak(text) {
    refreshVoices();
    if (!hasApi() || voices.length === 0) {
      return { ok: false, reasonKey: 'readAloudUnavailable' };
    }
    const chunks = splitSpeechChunks(text);
    if (chunks.length === 0) {
      return { ok: false, reasonKey: 'readerFindEmpty' };
    }
    stop();
    const token = ++sessionToken;
    const voice = voices.find((v) => v.voiceURI === selectedVoiceUri) ?? voices[0];
    speaking = true;
    onStateChange(getState());

    let idx = 0;
    function next() {
      if (token !== sessionToken) return;
      if (idx >= chunks.length) {
        speaking = false;
        onStateChange(getState());
        return;
      }
      const utterance = new Utterance(chunks[idx]);
      idx += 1;
      utterance.voice = voice;
      utterance.lang = voice.lang || language;
      utterance.rate = rate;
      utterance.onend = () => next();
      utterance.onerror = () => {
        if (token !== sessionToken) return;
        speaking = false;
        onStateChange(getState());
      };
      try {
        synth.speak(utterance);
      } catch (error) {
        log.warn(`read aloud failed (${error && error.name})`);
        speaking = false;
        onStateChange(getState());
      }
    }

    next();
    return { ok: true, chunks: chunks.length, voiceUri: voice.voiceURI };
  }

  return {
    getState,
    setVoice(voiceUri) {
      refreshVoices();
      if (voices.some((v) => v.voiceURI === voiceUri)) {
        selectedVoiceUri = voiceUri;
        onStateChange(getState());
      }
    },
    setRate(nextRate) {
      const n = Number(nextRate);
      if (Number.isFinite(n)) {
        rate = Math.min(2, Math.max(0.5, n));
        onStateChange(getState());
      }
    },
    speak,
    stop,
    dispose() {
      stop();
      if (synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', onVoicesChanged);
      }
    },
  };
}
