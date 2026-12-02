import { Icon } from './ui';
import { isNativeApp } from '../lib/native';

/** APK лежит на сервере отдельно от сборки (deploy/downloads), см. nginx /download/. */
export const APK_URL = '/download/redline.apk';

/**
 * Предлагаем APK только на Android в обычном браузере: в самом приложении (TWA) и в
 * установленном PWA display-mode = standalone, на компьютере и iPhone APK не нужен.
 */
export function shouldOfferApk(): boolean {
  if (isNativeApp()) return false;
  if (typeof navigator === 'undefined') return false;
  if (!/Android/i.test(navigator.userAgent)) return false;
  return !isInstalledApp();
}

/** Уже внутри приложения: APK (TWA) или установленный PWA. */
export function isInstalledApp(): boolean {
  if (document.referrer.startsWith('android-app://')) return true;
  return !!window.matchMedia?.('(display-mode: standalone)').matches;
}

/**
 * Для бокового меню: оно и так есть только в телефонной раскладке. Показываем и внутри
 * приложения — оттуда APK скачивают, чтобы переслать родным. Прячем только на iPhone/iPad.
 */
export function shouldOfferApkInMenu(): boolean {
  if (isNativeApp()) return false;
  if (typeof navigator === 'undefined') return false;
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return !ios;
}

export function AppDownload({ className }: { className?: string }) {
  if (!shouldOfferApk()) return null;
  return (
    <a className={`rl-btn rl-btn--secondary rl-btn--block app-download${className ? ` ${className}` : ''}`} href={APK_URL} download="Redline.apk">
      <Icon name="download" size={18} /> Скачать приложение
    </a>
  );
}
