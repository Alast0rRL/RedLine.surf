import { useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { QrCode } from '../components/QrCode';
import { AuthKeys } from './AuthKeys';
import { passkeySupported } from './passkeyClient';
import { errMsg, postJson, type ApiErr, type MeRes, type SessionInfo } from './authApi';

type Props = {
  me: MeRes;
  onReload: () => void;
  onLoggedOut: () => void;
};

/** Короткое имя браузера из UA. */
function browserName(ua: string): string {
  const s = ua || '';
  if (s === 'Домашний компьютер') return s;
  if (/Edg\//.test(s)) return 'Edge';
  if (/OPR\/|Opera/.test(s)) return 'Opera';
  if (/YaBrowser\//.test(s)) return 'Яндекс Браузер';
  if (/Firefox\//.test(s)) return 'Firefox';
  if (/Chrome\//.test(s) && !/Chromium/.test(s)) return 'Chrome';
  if (/Safari\//.test(s) && !/Chrome\//.test(s)) return 'Safari';
  if (!s) return 'Неизвестное устройство';
  return 'Браузер';
}

/** Локальные дата/время из unix-секунд. */
function fmtTime(sec: number): string {
  if (!sec) return '—';
  return new Date(sec * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Секрет группами по 4 для ручного ввода. */
function fmtSecret(s: string): string {
  return s.replace(/\s+/g, '').toUpperCase().match(/.{1,4}/g)?.join(' ') ?? s;
}

export function AuthAccount({ me, onReload, onLoggedOut }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);

  // Подключение запасного TOTP (когда его ещё нет)
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [totpMsg, setTotpMsg] = useState<string | null>(null);

  const revoke = async (id: string | 'others') => {
    setBusyId(String(id));
    setMsg(null);
    try {
      const { res, data } = await postJson<ApiErr & { ok?: boolean }>('/auth/api/sessions/revoke', { id });
      if (res.ok) { onReload(); return; }
      setMsg(errMsg(data, 'Не удалось завершить сессию'));
    } catch {
      setMsg('Нет связи с сервером');
    } finally {
      setBusyId(null);
    }
  };

  const toggleDevice = async (enabled: boolean) => {
    setBusyId('device');
    setMsg(null);
    try {
      const { res, data } = await postJson<ApiErr>('/auth/api/device/toggle', { enabled });
      if (res.ok) { onReload(); return; }
      setMsg(errMsg(data, 'Не удалось изменить'));
    } catch {
      setMsg('Нет связи с сервером');
    } finally {
      setBusyId(null);
    }
  };

  const logout = async () => {
    setBusyId('logout');
    try {
      await postJson('/auth/api/logout', {});
    } catch { /* всё равно выходим локально */ }
    onLoggedOut();
  };

  const regen = async () => {
    setBusyId('regen');
    setMsg(null);
    try {
      const { res, data } = await postJson<ApiErr & { backupCodes?: string[] }>('/auth/api/backup/regenerate', {});
      if (res.ok && Array.isArray(data?.backupCodes)) { setCodes(data.backupCodes); return; }
      if (res.status === 403) { setMsg('Для этого войдите заново'); return; }
      setMsg(errMsg(data, 'Не удалось создать коды'));
    } catch {
      setMsg('Нет связи с сервером');
    } finally {
      setBusyId(null);
    }
  };

  const copyCodes = async () => {
    if (!codes) return;
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  const startTotpSetup = async () => {
    setTotpBusy(true);
    setTotpMsg(null);
    try {
      const { res, data } = await postJson<ApiErr & { secret?: string; otpauth?: string }>('/auth/api/totp/setup', {});
      if (res.ok && data?.secret && data?.otpauth) {
        setSetup({ secret: data.secret, otpauth: data.otpauth });
        setTotpCode('');
        return;
      }
      if (res.status === 403) { setTotpMsg('Для этого войдите заново'); return; }
      if (res.status === 409) { onReload(); return; }
      setTotpMsg(errMsg(data, 'Не удалось начать подключение'));
    } catch {
      setTotpMsg('Нет связи с сервером');
    } finally {
      setTotpBusy(false);
    }
  };

  const confirmTotp = async (e?: FormEvent) => {
    e?.preventDefault();
    if (totpBusy || !/^\d{6}$/.test(totpCode)) return;
    setTotpBusy(true);
    setTotpMsg(null);
    try {
      const { res, data } = await postJson<ApiErr & { ok?: boolean; backupCodes?: string[] }>('/auth/api/totp/confirm', { code: totpCode });
      if (res.ok && data?.ok && Array.isArray(data.backupCodes)) {
        setCodes(data.backupCodes);
        setSetup(null);
        setTotpCode('');
        onReload();
        return;
      }
      if (res.status === 410) { setSetup(null); setTotpMsg('Настройка истекла, начните снова'); return; }
      setTotpMsg(errMsg(data, 'Неверный код'));
    } catch {
      setTotpMsg('Нет связи с сервером');
    } finally {
      setTotpBusy(false);
      setTotpCode('');
    }
  };

  const renderSession = (s: SessionInfo) => (
    <li key={s.id} className="rlid-session">
      <div className="rlid-session__main">
        <div className="rlid-session__name">
          {browserName(s.ua)}{s.current ? <span className="rlid-badge">это устройство</span> : null}
        </div>
        <div className="rlid-session__meta">
          {s.ip ? `${s.ip} · ` : ''}был(а) {fmtTime(s.lastSeen)}
        </div>
      </div>
      {!s.current && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busyId !== null}
          onClick={() => void revoke(s.id)}
        >
          Выйти
        </Button>
      )}
    </li>
  );

  return (
    <div className="stack">
      <p className="login__note">Вы вошли как <b className="rlid-user">{me.user}</b></p>

      <div className="rlid-block">
        <div className="rl-label">Сессии</div>
        <ul className="rlid-sessions">{me.sessions.map(renderSession)}</ul>
      </div>

      {msg && <p className="rl-hint rl-hint--error">{msg}</p>}

      <Button type="button" variant="secondary" size="md" block disabled={busyId !== null} onClick={() => void revoke('others')}>
        Выйти на всех других устройствах
      </Button>

      {!me.totp && (
        <div className="rlid-block">
          <div className="rl-label">Запасной способ входа</div>
          <p className="login__note">Подключите приложение-аутентификатор (Aegis, Google Authenticator) — пригодится, если RedHead недоступен</p>
          {!setup ? (
            <Button type="button" variant="secondary" size="sm" disabled={totpBusy} onClick={() => void startTotpSetup()}>
              {totpBusy ? 'Подготовка…' : 'Подключить'}
            </Button>
          ) : (
            <div className="stack">
              <div className="rlid-qr">
                <QrCode value={setup.otpauth} label="QR-код для приложения-аутентификатора" />
              </div>
              <div className="rlid-secret" aria-label="Секретный ключ">{fmtSecret(setup.secret)}</div>
              <a className="rlid-link rlid-center" href={setup.otpauth}>Открыть в приложении</a>
              <form className="stack" onSubmit={(e) => void confirmTotp(e)} noValidate>
                <Field
                  label="Код из приложения"
                  name="totp-setup"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={totpCode}
                  error={totpMsg}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  disabled={totpBusy}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  block
                  busy={totpBusy}
                  disabled={totpBusy || !/^\d{6}$/.test(totpCode)}
                >
                  Включить
                </Button>
              </form>
            </div>
          )}
          {totpMsg && !setup && <p className="rl-hint rl-hint--error">{totpMsg}</p>}
        </div>
      )}

      {me.device && (
        <div className="rlid-block">
          <div className="rlid-row">
            <span className="rl-label">Домашний компьютер</span>
            <span className="rlid-muted">{me.device.enabled ? 'вход в один клик' : 'выключен'}</span>
          </div>
          <Button type="button" variant="ghost" size="sm" disabled={busyId !== null} onClick={() => void toggleDevice(!me.device?.enabled)}>
            {me.device.enabled ? 'Выключить' : 'Включить'}
          </Button>
        </div>
      )}

      {passkeySupported() && <AuthKeys />}

      <div className="rlid-block">
        <div className="rlid-row">
          <span className="rl-label">Резервные коды</span>
          <span className="rlid-muted">осталось: {me.backupLeft}</span>
        </div>
        {codes ? (
          <div className="stack">
            <ul className="rlid-codes">
              {codes.map((c) => <li key={c} className="rlid-code">{c}</li>)}
            </ul>
            <Button type="button" variant="secondary" size="sm" onClick={() => void copyCodes()}>
              {copied ? 'Скопировано' : 'Скопировать'}
            </Button>
          </div>
        ) : (
          <Button type="button" variant="ghost" size="sm" disabled={busyId !== null} onClick={() => void regen()}>
            {busyId === 'regen' ? 'Создаём…' : 'Новые резервные коды'}
          </Button>
        )}
      </div>

      <Button type="button" variant="ghost" size="md" block disabled={busyId !== null} onClick={() => void logout()}>
        Выйти
      </Button>
    </div>
  );
}
