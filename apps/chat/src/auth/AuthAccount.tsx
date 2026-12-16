import { useState } from 'react';
import { Button } from '../components/ui';
import { errMsg, postJson, type ApiErr, type MeRes, type SessionInfo } from './authApi';

type Props = {
  me: MeRes;
  onReload: () => void;
  onLoggedOut: () => void;
};

/** Короткое имя браузера из UA. */
function browserName(ua: string): string {
  const s = ua || '';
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

export function AuthAccount({ me, onReload, onLoggedOut }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);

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
