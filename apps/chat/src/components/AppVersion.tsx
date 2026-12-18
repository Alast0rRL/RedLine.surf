import { useCallback, useEffect, useRef, useState } from 'react';
import { nativeInfo } from '../lib/native';
import { startNativeUpdate } from '../lib/update';
import { APK_URL, isInstalledApp } from './AppDownload';

interface LatestInfo {
  versionCode: number;
  versionName: string;
}

/** Версия приложения и кнопка «Проверить обновления». */
export function AppVersion() {
  const info = nativeInfo();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [apkLink, setApkLink] = useState(false);
  const cancelRef = useRef<(() => void) | null>(null);

  // остановить опрос нативного обновления при размонтировании
  useEffect(() => () => cancelRef.current?.(), []);

  const canCheck = info !== null || isInstalledApp() || /Android/i.test(navigator.userAgent);

  const check = useCallback(
    async (install: boolean) => {
      setBusy(true);
      setStatus('Проверяю…');
      try {
        const res = await fetch('/download/android/latest.json?t=' + Date.now(), { cache: 'no-store' });
        const latest = (await res.json()) as LatestInfo;
        const current = info?.build ?? 0;
        if (!(latest.versionCode > current)) {
          setStatus('У вас последняя версия');
        } else if (!install) {
          setStatus(`Доступна ${latest.versionName}`);
        } else {
          cancelRef.current?.();
          setApkLink(false);
          setBusy(true);
          cancelRef.current = startNativeUpdate((t, link, retry) => {
            setStatus(t);
            setApkLink(link);
            // исход известен (ошибка, нужно разрешение, версия последняя) — кнопка снова доступна
            if (link || retry || t === 'У вас последняя версия') setBusy(false);
          });
          return;
        }
      } catch {
        setStatus('Не удалось проверить обновления');
      } finally {
        setBusy(false);
      }
    },
    [info?.build],
  );

  useEffect(() => {
    if (canCheck) void check(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <p className="settings__version">
        {info
          ? `Redline ${info.version} (сборка ${info.build}) · веб ${__APP_VERSION__}`
          : `Redline Chat · веб ${__APP_VERSION__}`}
      </p>
      {canCheck && (
        <>
          <button
            type="button"
            className="rl-btn rl-btn--secondary rl-btn--block"
            disabled={busy}
            onClick={() => void check(true)}
          >
            Проверить обновления
          </button>
          <p className="settings__version">{status}</p>
          {apkLink && (
            <a href={APK_URL} download="Redline.apk" className="rl-btn rl-btn--secondary">
              Скачать APK
            </a>
          )}
        </>
      )}
    </>
  );
}
