// «Позвонить Максу» с домашнего компьютера: к звонку добавляется экран дома.
// Браузер на Wayland спрашивает разрешение на показ экрана при каждом звонке, поэтому картинку отдаёт
// локальная служба redline-screen-grab (MJPEG на 127.0.0.1), а здесь она через canvas становится дорожкой.
// Нет службы (любой другой компьютер) — ничего не происходит.
import { Track, type Room } from 'livekit-client';
import { getConfig } from '../config';

const URL_MJPEG = 'http://127.0.0.1:8798/screen.mjpg';
const FPS = 8;

/** Экран показываем только со своего домашнего аккаунта и только хозяину. */
export function sharesHomeScreen(selfId: string | null, peerId: string | undefined): boolean {
  const owner = getConfig().mariOwner;
  return !!owner && peerId === owner && !!selfId && selfId.startsWith('@home:');
}

export function publishHomeScreen(room: Room): () => void {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  let timer: number | undefined;
  let track: MediaStreamTrack | undefined;
  let stopped = false;

  img.onload = () => {
    if (stopped || timer !== undefined) return; // у MJPEG load может приходить на каждый кадр
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1280;
    canvas.height = img.naturalHeight || 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const draw = () => ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    draw();
    timer = window.setInterval(draw, 1000 / FPS);
    track = canvas.captureStream(FPS).getVideoTracks()[0];
    if (!track) return;
    void room.localParticipant
      .publishTrack(track, { source: Track.Source.ScreenShare, simulcast: false })
      .catch((e: unknown) => console.warn('home screen publish failed', e));
  };
  img.onerror = () => console.warn('home screen capture is not available');
  img.src = URL_MJPEG;

  return () => {
    if (stopped) return;
    stopped = true;
    img.onload = null;
    img.onerror = null;
    img.src = ''; // закрывает поток — служба перестаёт снимать экран
    if (timer !== undefined) window.clearInterval(timer);
    track?.stop();
  };
}
