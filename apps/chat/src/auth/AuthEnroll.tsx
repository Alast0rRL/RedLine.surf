import { useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { QrCode } from '../components/QrCode';
import { errMsg, postJson, type ApiErr } from './authApi';

type Props = {
  secret: string;
  otpauth: string;
  onDone: () => void;
};

/** Секрет группами по 4 для ручного ввода. */
function fmtSecret(s: string): string {
  return s.replace(/\s+/g, '').toUpperCase().match(/.{1,4}/g)?.join(' ') ?? s;
}

export function AuthEnroll({ secret, otpauth, onDone }: Props) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await postJson<ApiErr & { ok?: boolean; backupCodes?: string[] }>('/auth/api/mfa/totp', { code });
      if (res.ok && data?.ok && Array.isArray(data.backupCodes)) {
        setBackupCodes(data.backupCodes);
        return;
      }
      if (res.status === 410) { setError('Время вышло, войдите снова'); return; }
      setError(errMsg(data, 'Неверный код'));
    } catch {
      setError('Нет связи с сервером');
    } finally {
      setBusy(false);
      setCode('');
    }
  };

  const copyCodes = async () => {
    if (!backupCodes) return;
    try {
      await navigator.clipboard.writeText(backupCodes.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  if (backupCodes) {
    return (
      <div className="stack">
        <p className="login__note">Сохраните резервные коды — каждый срабатывает один раз. Они нужны, если телефона нет под рукой.</p>
        <ul className="rlid-codes">
          {backupCodes.map((c) => <li key={c} className="rlid-code">{c}</li>)}
        </ul>
        <Button type="button" variant="secondary" size="md" block onClick={() => void copyCodes()}>
          {copied ? 'Скопировано' : 'Скопировать'}
        </Button>
        <Button type="button" variant="primary" size="lg" block onClick={onDone}>
          Я сохранил(а), продолжить
        </Button>
      </div>
    );
  }

  return (
    <div className="stack">
      <p className="login__note">Отсканируйте QR в приложении-аутентификаторе (Aegis, Google Authenticator) или введите ключ вручную.</p>
      <div className="rlid-qr">
        <QrCode value={otpauth} label="QR-код для приложения-аутентификатора" />
      </div>
      <div className="rlid-secret" aria-label="Секретный ключ">{fmtSecret(secret)}</div>
      <a className="rlid-link rlid-center" href={otpauth}>Открыть в приложении</a>

      <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
        <Field
          label="Код из приложения"
          name="totp"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          maxLength={6}
          value={code}
          error={error}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          disabled={busy}
        />
        <Button
          type="submit"
          variant="primary"
          size="lg"
          block
          busy={busy}
          disabled={busy || !/^\d{6}$/.test(code)}
        >
          Включить
        </Button>
      </form>
    </div>
  );
}
