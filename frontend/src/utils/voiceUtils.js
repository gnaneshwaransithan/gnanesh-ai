export function getSpeechRecognitionClass() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported() {
  return Boolean(getSpeechRecognitionClass());
}

export function isSpeechSynthesisSupported() {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

export function stripMarkdownForSpeech(raw = '') {
  return String(raw || '')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/^[-*_]{3,}\s*$/gm, ' ')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/[*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function listSpeechVoices() {
  if (!isSpeechSynthesisSupported()) return [];
  try {
    return window.speechSynthesis.getVoices() || [];
  } catch {
    return [];
  }
}

export function stopSpeech() {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // ignore
  }
}

export function speakText({
  text,
  voiceURI = '',
  rate = 1,
  pitch = 1,
  muted = false,
  onStart,
  onEnd,
  onError,
}) {
  if (muted || !isSpeechSynthesisSupported()) {
    onEnd?.();
    return false;
  }
  const clean = stripMarkdownForSpeech(text);
  if (!clean) {
    onEnd?.();
    return false;
  }

  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(clean);
    utter.rate = Number.isFinite(Number(rate)) ? Math.min(2, Math.max(0.5, Number(rate))) : 1;
    utter.pitch = Number.isFinite(Number(pitch)) ? Math.min(2, Math.max(0.5, Number(pitch))) : 1;
    if (voiceURI) {
      const voices = listSpeechVoices();
      const match = voices.find((v) => v.voiceURI === voiceURI);
      if (match) utter.voice = match;
    }
    utter.onstart = () => onStart?.();
    utter.onend = () => onEnd?.();
    utter.onerror = (e) => onError?.(e);
    window.speechSynthesis.speak(utter);
    return true;
  } catch (err) {
    onError?.(err);
    return false;
  }
}

export function mapSpeechRecognitionError(errCode = '') {
  switch (errCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone permission was denied. Allow microphone access in your browser settings to use voice input.';
    case 'no-speech':
      return 'No speech was detected. Please try speaking again.';
    case 'audio-capture':
      return 'No microphone was found on this device.';
    case 'network':
      return 'Speech recognition network error. Check your internet connection.';
    default:
      return errCode ? `Voice recognition error: ${errCode}` : 'Voice recognition failed.';
  }
}
