import { useCallback, useEffect, useRef, useState } from 'react';
import { isNativeApp, nativeInfo } from '../lib/native';
import { startNativeUpdate } from '../lib/update';
import { APK_URL, isInstalledApp } from './AppDownload';

const DISMISS_KEY = 'rl-update-dismissed';
const RECHECK_MS = 6 * 60 * 60 * 1000;

interface LatestInfo {
  versionCode: number;
  versionName: string;
}

type Phase = 'idle' | 'native' | 'manual';

/** Баннер «доступно обновление» для Android-приложения; веб-часть отдаётся сервером, так что старые APK его тоже видят. */
export function UpdateBanner() {
  const [latest, setLatest] = useState<LatestInfo | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [nativeText, setNativeText] = useState('');
  const [apkLink, setApkLink] = useState(false);
  const cancelRef = useRef<(() => void) | null>(null);

  // остановить опрос нативного обновления при размонтировании
  useEffect(() => () => cancelRef.current?.(), []);

  const enabled =
    typeof navigator !== 'undefined' &&
    /Android/i.test(navigator.userAgent) &&
    (isNativeApp() || isInstalledApp());

  const check = useCallback(async () => {
    try {
      const res = await fetch('/download/android/latest.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as Partial<LatestInfo>;
      if (typeof data.versionCode !== 'number') return;
      const current = nativeInfo()?.build ?? 0;
      if (data.versionCode <= current) {
        setLatest(null);
        return;
      }
      let dismissed = false;
      try {
        dismissed = localStorage.getItem(DISMISS_KEY) === String(data.versionCode);
      } catch {
        /* localStorage недоступен — показываем баннер */
      }
      setLatest(dismissed ? null : { versionCode: data.versionCode, versionName: String(data.versionName ?? '') });
    } catch {
      /* сеть или битый JSON — баннер не показываем */
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void check();
    const id = window.setInterval(() => void check(), RECHECK_MS);
    return () => window.clearInterval(id);
  }, [enabled, check]);

  if (!enabled || !latest) return null;

  const update = () => {
    cancelRef.current?.();
    setPhase('native');
    setApkLink(false);
    cancelRef.current = startNativeUpdate((t, link, retry) => {
      setNativeText(t);
      setApkLink(link);
      if (retry) setPhase('idle');
    });
  };

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, String(latest.versionCode));
    } catch {
      /* игнорируем */
    }
    setLatest(null);
  };

  const text =
    phase === 'native' || nativeText
      ? nativeText
      : phase === 'manual'
        ? 'Откройте скачанный файл Redline.apk и нажмите «Обновить»'
        : `Доступно обновление Redline ${latest.versionName}`;

  return (
    <div
      role="status"
      style={{
        position: 'fixed',
        top: 'var(--chat-safe-top, env(safe-area-inset-top, 0px))',
        left: 0,
        right: 0,
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        gap: '0.5rem',
        padding: '0.5rem 0.75rem',
        background: 'var(--chat-solid)',
        color: 'var(--rl-color-text)',
        borderBottom: '1px solid var(--rl-color-border)',
      }}
    >
      <span style={{ flex: 1, minWidth: 0 }}>{text}</span>
      {apkLink && (
        <a href={APK_URL} download="Redline.apk" className="rl-btn rl-btn--secondary">
          Скачать APK
        </a>
      )}
      {phase === 'idle' && (
        <button type="button" className="rl-btn rl-btn--primary" onClick={update}>
          Обновить
        </button>
      )}
      <button type="button" aria-label="Скрыть" onClick={dismiss} style={{ background: 'none', border: 0, color: 'inherit', fontSize: '1.25rem', lineHeight: 1, cursor: 'pointer' }}>
        ×
      </button>
    </div>
  );
}
