import { useEffect, useState } from 'react';
import { enablePush } from '../lib/push';
import { useMatrix } from '../state/MatrixContext';
import { Button, toast } from './ui';
import '../styles/sounds.css';

const DISMISS_KEY = 'rl.push-prompt-dismissed';
const DISMISS_MS = 7 * 24 * 60 * 60 * 1000;

function isDismissed(): boolean {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && Date.now() - ts < DISMISS_MS;
  } catch {
    return false;
  }
}

function dismiss(): void {
  try {
    localStorage.setItem(DISMISS_KEY, String(Date.now()));
  } catch {
    /* ignore */
  }
}

/** Установленное приложение: PWA с главного экрана или Android-APK (TWA тоже открывается как standalone). */
function isInstalledApp(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as { standalone?: boolean }).standalone === true ||
    document.referrer.startsWith('android-app://')
  );
}

const AUTO_ASK_KEY = 'rl.push-auto-asked:';

/** Спросили ли системное разрешение сразу после входа (один раз на аккаунт). */
function takeAutoAsk(userId: string): boolean {
  try {
    if (localStorage.getItem(AUTO_ASK_KEY + userId)) return false;
    localStorage.setItem(AUTO_ASK_KEY + userId, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

export function PushPrompt({ className }: { className?: string }) {
  const { status, client } = useMatrix();
  const [hidden, setHidden] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const supported = typeof window !== 'undefined' && 'Notification' in window;
    const show = status === 'ready' && !!client && supported && Notification.permission === 'default' && !isDismissed();
    setHidden(!show);
  }, [status, client]);

  // В установленном приложении после входа сразу показываем системный запрос.
  // Если браузер требует жеста (iPhone) — запрос молча не пройдёт, останется плашка «Включить».
  useEffect(() => {
    if (status !== 'ready' || !client) return;
    if (!('Notification' in window) || Notification.permission !== 'default') return;
    const userId = client.getUserId();
    if (!userId || !isInstalledApp() || !takeAutoAsk(userId)) return;
    let alive = true;
    enablePush(client)
      .then((state) => {
        if (!alive) return;
        if (state === 'on') setHidden(true);
        else if (state === 'denied') {
          dismiss();
          setHidden(true);
        }
      })
      .catch((e) => console.warn('push auto-ask', e));
    return () => {
      alive = false;
    };
  }, [status, client]);

  if (hidden || status !== 'ready' || !client) return null;
  if (!('Notification' in window) || Notification.permission !== 'default') return null;

  const onLater = () => {
    dismiss();
    setHidden(true);
  };

  const onEnable = async () => {
    setBusy(true);
    try {
      const state = await enablePush(client);
      if (state === 'on') {
        setHidden(true);
      } else if (state === 'denied') {
        dismiss();
        setHidden(true);
      } else {
        toast('Не удалось включить уведомления', { variant: 'error' });
      }
    } catch (e) {
      console.error(e);
      toast('Не удалось включить уведомления', { variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const cls = className ? `push-prompt ${className}` : 'push-prompt';

  return (
    <div className={cls} role="status" aria-live="polite">
      <div className="push-prompt__text">Включить уведомления о сообщениях и звонках?</div>
      <div className="push-prompt__actions">
        <Button variant="primary" size="sm" busy={busy} disabled={busy} onClick={() => void onEnable()}>
          Включить
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onLater}>
          Позже
        </Button>
      </div>
    </div>
  );
}
