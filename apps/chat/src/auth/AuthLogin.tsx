import { useState, type FormEvent } from 'react';
import { Button, Field } from '../components/ui';
import { PinInput } from '../components/PinInput';
import { LoginShell } from '../components/LoginShell';
import { PIN_HINT, pinOk } from '../lib/pinRules';

/** Куда вернуть после входа: только https://*.redline.surf (сервер проверяет ещё раз). */
function target(): string {
  const rd = new URLSearchParams(location.search).get('rd') ?? '';
  try {
    const u = new URL(rd);
    if (u.protocol === 'https:' && (u.hostname === 'redline.surf' || u.hostname.endsWith('.redline.surf'))) return u.href;
  } catch { /* нет или кривой rd */ }
  return 'https://home.redline.surf/';
}

export function AuthLogin() {
  const [login, setLogin] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !login.trim() || !pinOk(pin)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/auth/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: login.trim(), pin }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(data?.error || 'Не удалось войти');
      location.replace(target());
    } catch (err) {
      setError(err instanceof TypeError ? 'Нет связи с сервером' : (err as Error).message);
      setPin('');
      setBusy(false);
    }
  };

  return (
    <LoginShell title="ID" eyebrow="Вход на сайты Redline">
      <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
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
        <p className="login__note">Тот же логин и PIN, что в Redline Chat</p>
      </form>
    </LoginShell>
  );
}
