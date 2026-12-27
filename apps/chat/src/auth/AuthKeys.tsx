import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { errMsg, getJson, postJson, type ApiErr } from './authApi';
import { builtInKeyAvailable, createPasskey, type RegisterOptions } from './passkeyClient';

/** Идёт подтверждение перед добавлением ключа. */
type Confirm = { id: string; number: number; totp: boolean };

export function AuthKeys() {
  const [count, setCount] = useState<number | null>(null);
  const [keys, setKeys] = useState<{ created: number; place: string }[]>([]);
  const [hasBuiltIn, setHasBuiltIn] = useState(false);
  const [builtIn, setBuiltIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [options, setOptions] = useState<RegisterOptions | null>(null);
  const [code, setCode] = useState('');

  const loadCount = useCallback(async () => {
    try {
      const { res, data } = await getJson<{ count: number; keys?: { created: number; place: string }[] }>('/auth/api/passkey/list');
      if (res.ok && data) { setCount(data.count); setKeys(data.keys ?? []); }
    } catch { /* счётчик не критичен */ }
  }, []);

  useEffect(() => { void loadCount(); }, [loadCount]);
  useEffect(() => { void builtInKeyAvailable().then(setHasBuiltIn); }, []);

  /** true — подтверждение уже есть и можно создавать ключ. */
  const fetchOptions = useCallback(async (): Promise<boolean> => {
    const { res, data } = await postJson<RegisterOptions & ApiErr>('/auth/api/passkey/register/options', {});
    if (res.ok && data) { setOptions(data); return true; }
    if (res.status === 403) return false;
    throw new Error(errMsg(data, 'Не удалось начать'));
  }, []);

  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await job();
    } catch (err) {
      const e = err as Error;
      setMsg(e.name === 'NotAllowedError' ? 'Ключ не добавлен: окно закрыто или не подтверждено'
        : e.name === 'InvalidStateError' ? 'Здесь ключ уже есть'
          : e instanceof TypeError ? 'Нет связи с сервером' : e.message);
    } finally {
      setBusy(false);
    }
  };

  const start = (onDevice: boolean) => run(async () => {
    setBuiltIn(onDevice);
    if (await fetchOptions()) return;
    const { res, data } = await postJson<Confirm & ApiErr>('/auth/api/stepup/start', { purpose: 'passkey' });
    if (!res.ok || !data) throw new Error(errMsg(data, 'Не удалось начать'));
    setConfirm(data);
  });

  // Ждём подтверждения числа на телефоне или в чате
  useEffect(() => {
    if (!confirm || options) return;
    let dead = false;
    let timer = 0;
    const poll = async () => {
      try {
        const { res, data } = await getJson<{ status?: string }>(`/auth/api/stepup/status?id=${encodeURIComponent(confirm.id)}`);
        if (dead) return;
        if (data?.status === 'approved') {
          if (await fetchOptions()) return;
        } else if (!res.ok || data?.status === 'denied' || data?.status === 'expired') {
          setConfirm(null);
          setMsg(data?.status === 'denied' ? 'Отклонено' : 'Запрос истёк, начните заново');
          return;
        }
      } catch { /* повторим */ }
      if (!dead) timer = window.setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => { dead = true; window.clearTimeout(timer); };
  }, [confirm, options, fetchOptions]);

  const sendCode = (e: FormEvent) => {
    e.preventDefault();
    if (!confirm || !/^\d{6}$/.test(code)) return;
    void run(async () => {
      const { res, data } = await postJson<ApiErr>('/auth/api/stepup/totp', { id: confirm.id, code });
      setCode('');
      if (!res.ok) throw new Error(errMsg(data, 'Неверный код'));
      await fetchOptions();
    });
  };

  const create = () => run(async () => {
    if (!options) return;
    try {
      const place = await createPasskey(options, builtIn);
      setMsg(place ? `Ключ добавлен. Сохранён: ${place}` : 'Ключ добавлен');
      await loadCount();
    } finally {
      setOptions(null);
      setConfirm(null);
    }
  });

  const remove = () => {
    if (!window.confirm('Удалить все ключи входа? Отпечаток для связи с домом тоже перестанет работать.')) return;
    void run(async () => {
      const { res, data } = await postJson<ApiErr>('/auth/api/passkey/remove', {});
      if (!res.ok) throw new Error(errMsg(data, 'Не удалось удалить'));
      await loadCount();
    });
  };

  return (
    <div className="rlid-block">
      <div className="rlid-row">
        <span className="rl-label">Ключи входа</span>
        <span className="rlid-muted">{count === null ? '' : `привязано: ${count}`}</span>
      </div>
      <p className="login__note">Вход без PIN и числа: Windows Hello, отпечаток или USB-ключ с PIN</p>
      {keys.map((key) => (
        <div className="rlid-row" key={key.created}>
          <span className="rlid-muted">{key.place}</span>
          <span className="rlid-muted">{new Date(key.created).toLocaleDateString('ru-RU')}</span>
        </div>
      ))}

      {options ? (
        <Button type="button" variant="primary" size="md" block disabled={busy} onClick={() => void create()}>
          {builtIn ? 'Приложить палец' : 'Создать ключ'}
        </Button>
      ) : confirm ? (
        <div className="stack">
          <p className="login__note">Подтвердите это число в чате или RedHead: <b className="rlid-user">{confirm.number}</b></p>
          {confirm.totp && (
            <form className="stack" onSubmit={sendCode} noValidate>
              <Field
                label="Или код из приложения"
                name="passkey-totp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                disabled={busy}
              />
              <Button type="submit" variant="secondary" size="sm" disabled={busy || !/^\d{6}$/.test(code)}>Проверить</Button>
            </form>
          )}
        </div>
      ) : (
        <>
          {hasBuiltIn && (
            <Button type="button" variant="primary" size="md" block disabled={busy} onClick={() => void start(true)}>
              Отпечаток на этом ПК
            </Button>
          )}
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void start(false)}>
            {hasBuiltIn ? 'Другой ключ: USB или телефон' : 'Добавить ключ'}
          </Button>
        </>
      )}

      {!!count && !confirm && !options && (
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={remove}>Удалить все ключи</Button>
      )}
      {msg && <p className="rl-hint">{msg}</p>}
    </div>
  );
}
