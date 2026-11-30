import { Icon } from './ui';

/** APK лежит на сервере отдельно от сборки (deploy/downloads), см. nginx /download/. */
export const APK_URL = '/download/redline.apk';

/**
 * Предлагаем APK только на Android в обычном браузере: в самом приложении (TWA) и в
 * установленном PWA display-mode = standalone, на компьютере и iPhone APK не нужен.
 */
export function shouldOfferApk(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (!/Android/i.test(navigator.userAgent)) return false;
  if (document.referrer.startsWith('android-app://')) return false;
  return !window.matchMedia?.('(display-mode: standalone)').matches;
}

export function AppDownload({ className }: { className?: string }) {
  if (!shouldOfferApk()) return null;
  return (
    <a className={`rl-btn rl-btn--secondary rl-btn--block app-download${className ? ` ${className}` : ''}`} href={APK_URL} download="Redline.apk">
      <Icon name="download" size={18} /> Скачать приложение
    </a>
  );
}
