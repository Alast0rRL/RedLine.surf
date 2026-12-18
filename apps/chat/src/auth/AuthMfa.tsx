import { useEffect, useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { errMsg, getJson, postJson, type ApiErr } from './authApi';

type Props = {
  number: number;
  push: boolean;
  totp: boolean;
  onApproved: () => void;
  onBack: (msg: string) => void;
};

export function AuthMfa({ number, push, totp, onApproved, onBack }: Props) {
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState('');
  const [showBackup, setShowBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Опрос статуса подтверждения на телефоне.
  useEffect(() => {
    let dead = false;
    const tick = async () => {
      try {
        const { res, data } = await getJson<{ status?: string } & ApiErr>('/auth/api/mfa/status');
        if (dead) return;
        if (res.status === 410 || data?.status === 'expired') {
          onBack('Время вышло, войдите снова');
          return;
        }
        if (data?.status === 'approved') {
          onApproved();
          return;
        }
        if (data?.status === 'denied') {
          onBack('Вход отклонён на телефоне');
        }
      } catch {
        /* сеть моргнула — попробуем на следующем тике */
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 2000);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [onApproved, onBack]);

  const submitTotp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await postJson<ApiErr & { ok?: boolean }>('/auth/api/mfa/totp', { code });
      if (res.ok && data?.ok) { onApproved(); return; }
      if (res.status === 410) { onBack('Время вышло, войдите снова'); return; }
      setError(errMsg(data, 'Неверный код'));
    } catch {
      setError('Нет связи с сервером');
    } finally {
      setBusy(false);
      setCode('');
    }
  };

  const submitBackup = async (e?: FormEvent) => {
    e?.preventDefault();
    const v = backup.trim();
    if (busy || !v) return;
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await postJson<ApiErr & { ok?: boolean }>('/auth/api/mfa/backup', { code: v });
      if (res.ok && data?.ok) { onApproved(); return; }
      if (res.status === 410) { onBack('Время вышло, войдите снова'); return; }
      setError(errMsg(data, 'Неверный резервный код'));
    } catch {
      setError('Нет связи с сервером');
    } finally {
      setBusy(false);
      setBackup('');
    }
  };

  return (
    <div className="stack">
      <div className="rlid-mfa-number" aria-label={`Число для подтверждения: ${number}`}>{number}</div>
      <p className="login__note rlid-center">
        {push ? 'На телефоне в RedHead нажмите это число' : 'Введите код из приложения-аутентификатора'}
      </p>

      {totp && (
        <>
          <form className="stack" onSubmit={(e) => void submitTotp(e)} noValidate>
            <Field
              label="Код из приложения"
              name="totp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              value={code}
              error={showBackup ? null : error}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              disabled={busy}
            />
            <Button
              type="submit"
              variant="primary"
              size="lg"
              block
              busy={busy && !showBackup}
              disabled={busy || !/^\d{6}$/.test(code)}
            >
              Подтвердить кодом
            </Button>
          </form>

          <button type="button" className="rlid-link" onClick={() => { setShowBackup((v) => !v); setError(null); }}>
            {showBackup ? 'Скрыть резервный код' : 'Резервный код'}
          </button>

          {showBackup && (
            <form className="stack" onSubmit={(e) => void submitBackup(e)} noValidate>
              <label className="rl-field">
                <span className="rl-label">Резервный код</span>
                <input
                  className="rl-input"
                  type="text"
                  name="backup"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={backup}
                  onChange={(e) => setBackup(e.target.value)}
                  disabled={busy}
                />
                {error && <span className="rl-hint rl-hint--error">{error}</span>}
              </label>
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                block
                busy={busy && showBackup}
                disabled={busy || !backup.trim()}
              >
                Войти с резервным кодом
              </Button>
            </form>
          )}
        </>
      )}
    </div>
  );
}
