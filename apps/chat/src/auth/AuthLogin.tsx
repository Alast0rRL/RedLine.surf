import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { PinInput } from '../components/PinInput';
import { LoginShell } from '../components/LoginShell';
import { PIN_HINT, pinOk } from '../lib/pinRules';
import { errMsg, getJson, postJson, type ApiErr, type LoginRes, type MeRes } from './authApi';
import { AuthMfa } from './AuthMfa';
import { AuthEnroll } from './AuthEnroll';
import { AuthAccount } from './AuthAccount';
import { loginWithPasskey, passkeySupported } from './passkeyClient';

/** Куда вернуть после входа: только https://*.redline.surf (сервер проверяет ещё раз). */
function target(): string {
  const rd = new URLSearchParams(location.search).get('rd') ?? '';
  try {
    const u = new URL(rd);
    if (u.protocol === 'https:' && (u.hostname === 'redline.surf' || u.hostname.endsWith('.redline.surf'))) return u.href;
  } catch { /* нет или кривой rd */ }
  return 'https://home.redline.surf/';
}

function hasRd(): boolean {
  return new URLSearchParams(location.search).has('rd');
}

/** Просьба подтвердить вход ещё раз (max_age на странице раздела). */
function needReauth(): boolean {
  return new URLSearchParams(location.search).get('reauth') === '1';
}

type Step =
  | { name: 'loading' }
  | { name: 'login' }
  | { name: 'mfa'; number: number; push: boolean; totp: boolean }
  | { name: 'enroll'; secret: string; otpauth: string }
  | { name: 'account'; me: MeRes };

export function AuthLogin() {
  const [step, setStep] = useState<Step>({ name: 'loading' });
  const [login, setLogin] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const goTarget = useCallback(() => { location.replace(target()); }, []);

  // На самом домашнем компьютере вместо ключа — одна кнопка (сервер сам решает, он ли это)
  const [homePc, setHomePc] = useState(false);
  useEffect(() => {
    getJson<{ available: boolean }>('/auth/api/device')
      .then(({ data }) => setHomePc(Boolean(data?.available)))
      .catch(() => { /* обычный вход */ });
  }, []);

  // При загрузке: если уже вошли — аккаунт или сразу редирект (когда есть rd).
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const { res, data } = await getJson<MeRes>('/auth/api/me');
        if (dead) return;
        if (res.ok && data && typeof data.user === 'string') {
          if (hasRd() && !needReauth()) { goTarget(); return; }
          setStep(needReauth() ? { name: 'login' } : { name: 'account', me: data });
          return;
        }
      } catch { /* нет сессии/сети — покажем форму входа */ }
      if (!dead) setStep({ name: 'login' });
    })();
    return () => { dead = true; };
  }, [goTarget]);

  const reloadMe = useCallback(async () => {
    try {
      const { res, data } = await getJson<MeRes>('/auth/api/me');
      if (res.ok && data && typeof data.user === 'string') {
        setStep({ name: 'account', me: data });
        return;
      }
    } catch { /* ignore */ }
    setStep({ name: 'login' });
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !login.trim() || !pinOk(pin)) return;
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await postJson<LoginRes & ApiErr>('/auth/api/login', { login: login.trim(), pin });
      if (!res.ok) throw new Error(errMsg(data, 'Не удалось войти'));
      if (!data) throw new Error('Не удалось войти');
      if ('ok' in data && data.ok) { goTarget(); return; }
      if ('step' in data && data.step === 'mfa') {
        setStep({ name: 'mfa', number: data.number, push: data.push, totp: data.totp });
        return;
      }
      if ('step' in data && data.step === 'enroll') {
        setStep({ name: 'enroll', secret: data.secret, otpauth: data.otpauth });
        return;
      }
      throw new Error('Не удалось войти');
    } catch (err) {
      setError(err instanceof TypeError ? 'Нет связи с сервером' : (err as Error).message);
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  const submitKey = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await loginWithPasskey();
      goTarget();
    } catch (err) {
      const e = err as Error;
      setError(e.name === 'NotAllowedError'
        ? 'Вход ключом отменён'
        : e instanceof TypeError ? 'Нет связи с сервером' : e.message);
    } finally {
      setBusy(false);
    }
  };

  const submitHomePc = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { res, data } = await postJson<ApiErr>('/auth/api/device/login', {});
      if (!res.ok) throw new Error(errMsg(data, 'Не удалось войти'));
      goTarget();
    } catch (err) {
      setError(err instanceof TypeError ? 'Нет связи с сервером' : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const backToLogin = useCallback((msg: string) => {
    setError(msg);
    setPin('');
    setLogin('');
    setStep({ name: 'login' });
  }, []);

  const title = step.name === 'enroll' ? 'ID' : 'ID';
  const eyebrow = step.name === 'enroll'
    ? 'Настройте второй фактор'
    : step.name === 'account'
      ? 'Аккаунт Redline'
      : 'Вход на сайты Redline';

  return (
    <LoginShell title={title} eyebrow={eyebrow}>
      {step.name === 'loading' && <p className="login__note">Проверяем вход…</p>}

      {step.name === 'login' && (
        <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
          {needReauth() && <p className="login__note">Для этого раздела подтвердите вход ещё раз</p>}
          {homePc && (
            <Button type="button" variant="primary" size="lg" block disabled={busy} onClick={() => void submitHomePc()}>
              Войти на этом компьютере
            </Button>
          )}
          <Field
            label="Телефон или логин"
            name="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            disabled={busy}
            required
          />
          <PinInput
            label="PIN"
            name="pin"
            labelHint={PIN_HINT}
            value={pin}
            error={error}
            onChange={(e) => setPin(e.target.value)}
            disabled={busy}
            required
          />
          <Button type="submit" variant="primary" size="lg" block busy={busy} disabled={busy || !login.trim() || !pinOk(pin)}>
            Войти
          </Button>
          {!homePc && passkeySupported() && (
            <Button type="button" variant="secondary" size="lg" block disabled={busy} onClick={() => void submitKey()}>
              Войти ключом
            </Button>
          )}
          <p className="login__note">Тот же логин и PIN, что в Redline Chat</p>
        </form>
      )}

      {step.name === 'mfa' && (
        <AuthMfa
          number={step.number}
          push={step.push}
          totp={step.totp}
          onApproved={goTarget}
          onBack={backToLogin}
        />
      )}

      {step.name === 'enroll' && (
        <AuthEnroll
          secret={step.secret}
          otpauth={step.otpauth}
          onDone={goTarget}
        />
      )}

      {step.name === 'account' && (
        <AuthAccount
          me={step.me}
          onReload={() => void reloadMe()}
          onLoggedOut={() => { location.reload(); }}
        />
      )}
    </LoginShell>
  );
}
