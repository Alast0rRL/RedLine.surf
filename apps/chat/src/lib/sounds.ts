import { readSound, type SoundKind } from './soundStore';

export type { SoundKind } from './soundStore';

export type RingtoneId = 'redline' | 'classic' | 'soft' | 'retro' | 'custom';
export type NotifyId = 'drop' | 'redline' | 'quiet' | 'none' | 'custom';

export const RINGTONES: { id: RingtoneId; label: string }[] = [
  { id: 'redline', label: 'RedLine' },
  { id: 'classic', label: 'Классический' },
  { id: 'soft', label: 'Мягкий' },
  { id: 'retro', label: 'Ретро' },
  { id: 'custom', label: 'Свой звук' },
];

export const NOTIFY_SOUNDS: { id: NotifyId; label: string }[] = [
  { id: 'drop', label: 'Колокольчик' },
  { id: 'redline', label: 'RedLine' },
  { id: 'quiet', label: 'Тихий' },
  { id: 'none', label: 'Без звука' },
  { id: 'custom', label: 'Свой звук' },
];

/* Общий AudioContext: создаём только после жеста пользователя. */

type Melody = (ctx: BaseAudioContext, out: AudioNode, at: number) => number;
type Mode = 'incoming' | 'outgoing';
interface Playback {
  stop(): void;
}

let audio: AudioContext | null = null;
let unlockInstalled = false;
let ringToken = 0;
let ringPlayback: Playback | null = null;
let vibrateTimer: number | undefined;
const customBuffers: Partial<Record<SoundKind, AudioBuffer>> = {};

function audioContext(): AudioContext | null {
  try {
    if (!audio) audio = new AudioContext();
    if (audio.state === 'suspended') void audio.resume().catch(() => undefined);
    return audio;
  } catch {
    return null;
  }
}

function unlockAudio(): void {
  const ctx = audioContext();
  if (!ctx || ctx.state !== 'running') return;
  try {
    // Один тихий сэмпл снимает блокировку воспроизведения на iOS.
    const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start();
  } catch {
    /* разблокировать звук не удалось */
  }
}

function onVisible(): void {
  if (document.visibilityState === 'visible') unlockAudio();
}

export function installAudioUnlock(): void {
  if (unlockInstalled || typeof window === 'undefined' || typeof document === 'undefined') return;
  unlockInstalled = true;
  try {
    window.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
    window.addEventListener('keydown', unlockAudio, { capture: true, passive: true });
    window.addEventListener('touchend', unlockAudio, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisible);
  } catch {
    unlockInstalled = false;
  }
}

/* Синтез мелодий: синус плюс гармоника с экспоненциальным затуханием. */

function note(
  ctx: BaseAudioContext,
  out: AudioNode,
  freq: number,
  at: number,
  duration: number,
  gain: number,
  type: OscillatorType = 'sine',
  harmonicGain = 0.25,
): void {
  const peak = Math.max(0.0002, gain);
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, at);
  env.gain.exponentialRampToValueAtTime(peak, at + 0.015);
  env.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  env.connect(out);

  const base = ctx.createOscillator();
  base.type = type;
  base.frequency.setValueAtTime(freq, at);
  base.connect(env);
  base.start(at);
  base.stop(at + duration + 0.02);
  base.onended = () => {
    base.disconnect();
    env.disconnect();
  };

  const harmonic = ctx.createOscillator();
  const harmonicEnv = ctx.createGain();
  harmonic.type = 'sine';
  harmonic.frequency.setValueAtTime(freq * 2, at);
  harmonicEnv.gain.setValueAtTime(0.0001, at);
  harmonicEnv.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * harmonicGain), at + 0.015);
  harmonicEnv.gain.exponentialRampToValueAtTime(0.0001, at + duration * 0.7);
  harmonic.connect(harmonicEnv).connect(out);
  harmonic.start(at);
  harmonic.stop(at + duration + 0.02);
  harmonic.onended = () => {
    harmonic.disconnect();
    harmonicEnv.disconnect();
  };
}

function melodyRedline(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  // Две ноты, как марimbа.
  note(ctx, out, 784, at, 0.36, 0.2, 'sine', 0.3);
  note(ctx, out, 587, at + 0.3, 0.5, 0.17, 'sine', 0.3);
  note(ctx, out, 880, at + 1.05, 0.3, 0.15, 'sine', 0.25);
  note(ctx, out, 659, at + 1.34, 0.5, 0.17, 'sine', 0.3);
  note(ctx, out, 784, at + 2.15, 0.3, 0.12, 'sine', 0.2);
  return 3;
}

function melodyClassic(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  // Привычные 440/480, громче старого 0.08.
  note(ctx, out, 440, at, 0.5, 0.18, 'sine', 0.15);
  note(ctx, out, 480, at + 0.5, 0.5, 0.18, 'sine', 0.15);
  return 3;
}

function melodySoft(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  const notes = [523, 659, 784, 1047];
  notes.forEach((freq, i) => note(ctx, out, freq, at + i * 0.22, 0.42, 0.09, 'sine', 0.16));
  return 3;
}

function melodyRetro(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  // 8-битный сигнал на квадратных волнах, тише остальных.
  const beeps = [880, 660, 880, 990, 740, 990];
  beeps.forEach((freq, i) => note(ctx, out, freq, at + i * 0.19, 0.13, 0.055, 'square', 0.08));
  return 3;
}

function melodyOutgoing(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  // Исходящий: фиксированные 425 Гц, 1 с звука / 4 с паузы.
  note(ctx, out, 425, at, 1, 0.15, 'sine', 0.15);
  return 5;
}

/* Колокольчик: синус с тихими 2-й и 3-й гармониками, быстрая атака и долгий спад. */
function bell(ctx: BaseAudioContext, out: AudioNode, freq: number, at: number, duration: number, gain: number): void {
  const partials: [number, number, number][] = [[1, 1, 1], [2, 0.16, 0.55], [3, 0.045, 0.35]];
  for (const [mult, level, share] of partials) {
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, at);
    env.gain.exponentialRampToValueAtTime(gain * level, at + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, at + 0.006 + duration * share);
    env.connect(out);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq * mult, at);
    osc.connect(env);
    osc.start(at);
    osc.stop(at + duration + 0.02);
    osc.onended = () => {
      osc.disconnect();
      env.disconnect();
    };
  }
}

function melodyDrop(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  // Мягкий колокольчик ми → си (тот же звук записан в Android res/raw/drop.wav).
  bell(ctx, out, 659, at, 0.5, 0.15);
  bell(ctx, out, 988, at + 0.11, 0.9, 0.13);
  return 1.1;
}

function melodyNotifyRedline(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  note(ctx, out, 880, at, 0.13, 0.17, 'sine', 0.25);
  note(ctx, out, 1175, at + 0.13, 0.18, 0.17, 'sine', 0.25);
  return 0.4;
}

function melodyQuiet(ctx: BaseAudioContext, out: AudioNode, at: number): number {
  note(ctx, out, 2000, at, 0.05, 0.03, 'sine', 0.08);
  note(ctx, out, 1500, at + 0.06, 0.05, 0.02, 'sine', 0.08);
  return 0.2;
}

const RING_MELODIES: Record<Exclude<RingtoneId, 'custom'>, Melody> = {
  redline: melodyRedline,
  classic: melodyClassic,
  soft: melodySoft,
  retro: melodyRetro,
};

const NOTIFY_MELODIES: Record<Exclude<NotifyId, 'none' | 'custom'>, { melody: Melody; duration: number }> = {
  drop: { melody: melodyDrop, duration: 1.1 },
  redline: { melody: melodyNotifyRedline, duration: 0.4 },
  quiet: { melody: melodyQuiet, duration: 0.2 },
};

/* Воспроизведение: WebAudio, а если контекст ещё заблокирован — HTMLAudio с WAV. */

function silence(out: GainNode): void {
  try {
    const now = out.context.currentTime;
    out.gain.cancelScheduledValues(now);
    out.gain.setValueAtTime(0, now);
    out.disconnect();
  } catch {
    /* узел уже отключён */
  }
}

function playWebLoop(melody: Melody, period: number): Playback | null {
  const ctx = audioContext();
  if (!ctx || ctx.state !== 'running') return null;
  try {
    const out = ctx.createGain();
    out.connect(ctx.destination);
    const tick = () => melody(ctx, out, ctx.currentTime + 0.02);
    tick();
    const timer = window.setInterval(tick, period * 1000);
    return {
      stop() {
        window.clearInterval(timer);
        silence(out);
      },
    };
  } catch {
    return null;
  }
}

function playWebOnce(melody: Melody, duration: number): Playback | null {
  const ctx = audioContext();
  if (!ctx || ctx.state !== 'running') return null;
  try {
    const out = ctx.createGain();
    out.connect(ctx.destination);
    melody(ctx, out, ctx.currentTime + 0.02);
    const timer = window.setTimeout(() => silence(out), Math.ceil((duration + 0.2) * 1000));
    return {
      stop() {
        window.clearTimeout(timer);
        silence(out);
      },
    };
  } catch {
    return null;
  }
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
}

function encodeWav(buffer: AudioBuffer): Blob {
  const samples = buffer.getChannelData(0);
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([view.buffer as ArrayBuffer], { type: 'audio/wav' });
}

async function renderWav(melody: Melody, duration: number): Promise<Blob | null> {
  try {
    const rate = 44100;
    const offline = new OfflineAudioContext(1, Math.ceil(rate * duration), rate);
    melody(offline, offline.destination, 0);
    const rendered = await offline.startRendering();
    return encodeWav(rendered);
  } catch {
    return null;
  }
}

function playHtml(blob: Blob, loop: boolean): Playback | null {
  try {
    const url = URL.createObjectURL(blob);
    const element = new Audio();
    element.src = url;
    element.loop = loop;
    void element.play().catch(() => undefined);
    return {
      stop() {
        try {
          element.pause();
          element.src = '';
        } catch {
          /* элемент уже остановлен */
        }
        URL.revokeObjectURL(url);
      },
    };
  } catch {
    return null;
  }
}

async function playHtmlRendered(melody: Melody, duration: number, loop: boolean): Promise<Playback | null> {
  const blob = await renderWav(melody, duration);
  return blob ? playHtml(blob, loop) : null;
}

async function playCustom(blob: Blob, kind: SoundKind, loop: boolean): Promise<Playback | null> {
  const ctx = audioContext();
  if (ctx && ctx.state === 'running') {
    try {
      let buffer = customBuffers[kind];
      if (!buffer) {
        buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
        customBuffers[kind] = buffer;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = loop;
      source.connect(ctx.destination);
      source.start();
      return {
        stop() {
          try {
            source.stop();
          } catch {
            /* буфер уже остановлен */
          }
          source.disconnect();
        },
      };
    } catch {
      /* декодирование не удалось — играем через HTMLAudio */
    }
  }
  return playHtml(blob, loop);
}

/* Выбор звуков. */

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* настройку сохранить не удалось */
  }
}

function isRingtone(id: string | null): id is RingtoneId {
  return RINGTONES.some((item) => item.id === id);
}

function isNotify(id: string | null): id is NotifyId {
  return NOTIFY_SOUNDS.some((item) => item.id === id);
}

export function getRingtone(): RingtoneId {
  const id = storageGet('rl.ringtone');
  return isRingtone(id) ? id : 'redline';
}

export function setRingtone(id: RingtoneId): void {
  if (isRingtone(id)) storageSet('rl.ringtone', id);
}

export function getNotifySound(): NotifyId {
  const id = storageGet('rl.notifySound');
  return isNotify(id) ? id : 'drop';
}

export function setNotifySound(id: NotifyId): void {
  if (isNotify(id)) storageSet('rl.notifySound', id);
}

/* Звонок. */

function vibrate(pattern: number | number[]): void {
  try {
    const nav = navigator as unknown as { vibrate?: (value: number | number[]) => boolean };
    nav.vibrate?.(pattern);
  } catch {
    /* вибрация не поддерживается */
  }
}

function startVibration(): void {
  if (vibrateTimer !== undefined) return;
  vibrate([400, 200, 400, 1200]);
  vibrateTimer = window.setInterval(() => vibrate([400, 200, 400, 1200]), 2200);
}

export function stopRing(): void {
  ringToken += 1;
  if (vibrateTimer !== undefined) {
    window.clearInterval(vibrateTimer);
    vibrateTimer = undefined;
    vibrate(0);
  }
  ringPlayback?.stop();
  ringPlayback = null;
}

function usePlayback(playback: Playback | null, token: number): void {
  if (token !== ringToken) {
    playback?.stop();
    return;
  }
  ringPlayback = playback;
}

async function startCustomRing(token: number): Promise<void> {
  const blob = await readSound('ringtone');
  if (token !== ringToken) return;
  if (blob) {
    usePlayback(await playCustom(blob, 'ringtone', true), token);
    if (ringPlayback) return;
  }
  // Нет сохранённого звука — играем встроенный.
  usePlayback(playWebLoop(melodyRedline, 3), token);
  if (!ringPlayback) usePlayback(await playHtmlRendered(melodyRedline, 3, true), token);
}

export function ring(mode: Mode): void {
  installAudioUnlock();
  stopRing();
  const token = ringToken;
  if (mode === 'incoming') startVibration();
  if (mode === 'outgoing') {
    usePlayback(playWebLoop(melodyOutgoing, 5), token);
    if (!ringPlayback) void playHtmlRendered(melodyOutgoing, 5, true).then((pb) => usePlayback(pb, token));
    return;
  }
  const id = getRingtone();
  if (id === 'custom') {
    void startCustomRing(token);
    return;
  }
  const melody = RING_MELODIES[id];
  usePlayback(playWebLoop(melody, 3), token);
  if (!ringPlayback) void playHtmlRendered(melody, 3, true).then((pb) => usePlayback(pb, token));
}

/* Уведомления и предпросмотр. */

export function playNotifySound(): void {
  installAudioUnlock();
  const id = getNotifySound();
  if (id === 'none') return;
  if (id === 'custom') {
    void readSound('notify').then((blob) => {
      if (blob) void playCustom(blob, 'notify', false);
    });
    return;
  }
  const sound = NOTIFY_MELODIES[id];
  if (playWebOnce(sound.melody, sound.duration)) return;
  void playHtmlRendered(sound.melody, sound.duration, false);
}

export function previewSound(kind: SoundKind, id: string): () => void {
  installAudioUnlock();
  let stopped = false;
  let playback: Playback | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    playback?.stop();
    playback = null;
  };
  const assign = (next: Playback | null): void => {
    if (stopped) {
      next?.stop();
      return;
    }
    playback = next;
  };
  const loop = kind === 'ringtone';

  if (id === 'custom') {
    void readSound(kind).then((blob) => {
      if (stopped || !blob) return;
      void playCustom(blob, kind, loop).then(assign);
    });
    return stop;
  }

  if (loop) {
    const melody = RING_MELODIES[id as keyof typeof RING_MELODIES] ?? melodyRedline;
    assign(playWebLoop(melody, 3));
    if (!playback) void playHtmlRendered(melody, 3, true).then(assign);
    return stop;
  }

  if (id === 'none') return stop;
  if (id === 'mari') {
    // звук RedHead — готовый файл (тот же, что в Android-приложении)
    const audio = new Audio('/sounds/mari.wav');
    void audio.play().catch(() => {});
    assign({ stop: () => { audio.pause(); audio.currentTime = 0; } } as Playback);
    return stop;
  }
  const sound = NOTIFY_MELODIES[id as keyof typeof NOTIFY_MELODIES] ?? NOTIFY_MELODIES.drop;
  assign(playWebOnce(sound.melody, sound.duration));
  if (!playback) void playHtmlRendered(sound.melody, sound.duration, false).then(assign);
  return stop;
}

try {
  installAudioUnlock();
} catch {
  /* установка отложена до первого воспроизведения */
}
