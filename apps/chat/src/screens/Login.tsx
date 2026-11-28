import { useState, type FormEvent } from 'react';
import { friendlyError } from '../lib/account';
import { PIN_HINT, pinOk } from '../lib/pin';
import { fetchLinkByPhone, loginExists, normalizeFamilyLogin, normalizeLogin, normalizePhone } from '../lib/phone';
import { useMatrix } from '../state/MatrixContext';
import { Button, Field, RedLines } from '../components/ui';
import { PinInput } from '../components/PinInput';
import { ThemeToggle } from '../components/ThemeToggle';
import { Blobs, Waves } from '../components/Waves';

/** Ник, с которым ушли со входа на регистрацию: экран регистрации подставит его. */
export const REG_NICK_KEY = 'rl.regNick';

const wrongCredentials = (e: unknown): boolean => {
  const err = e as { httpStatus?: number; status?: number; errcode?: string } | null;
  return err?.httpStatus === 401 || err?.status === 401 || err?.errcode === 'M_FORBIDDEN';
};

export function Login({ mode }: { mode: 'family' | 'mc' | 'any' }) {
  const mc = mode === 'mc';
  const any = mode === 'any';
  const { enterPin, error: sessionError } = useMatrix();
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Логина нет ни в одном мире: предлагаем регистрацию (ник Minecraft — он и есть логин). */
  const [notFound, setNotFound] = useState<string | null>(null);

  const toRegister = (nick: string) => {
    try { sessionStorage.setItem(REG_NICK_KEY, nick); } catch { /* приватный режим */ }
    location.hash = '#/mc';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !pinOk(pin)) return;
    const input = phone.trim();
    const isPhone = !!normalizePhone(input);
    const familyOk = isPhone || !!normalizeFamilyLogin(input);
    const playerOk = !!normalizeLogin(input);
    if (!(mc ? playerOk : familyOk)) {
      setError(mc ? 'Введите ник' : mode === 'family' ? 'Введите номер телефона или логин' : 'Введите номер телефона, логин или ник');
      return;
    }
    setBusy(true);
    setError(null);
    setNotFound(null);
    if (!isPhone && (await loginExists(input)) === false) setNotFound(input);
    try {
      // ссылку отдаёт сервер, дальше вход идёт ровно как по ссылке (enterPin запомнит её)
      let link: Awaited<ReturnType<typeof fetchLinkByPhone>>;
      if (mc) {
        link = await fetchLinkByPhone(input, pin, 'player');
      } else if (!any || isPhone) {
        link = await fetchLinkByPhone(input, pin, 'family');
      } else {
        try {
          link = await fetchLinkByPhone(input, pin, 'family');
        } catch (err) {
          if (!wrongCredentials(err)) throw err;
          link = await fetchLinkByPhone(input, pin, 'player');
        }
      }
      await enterPin(link, pin);
    } catch (err) {
      setError(wrongCredentials(err) ? 'Неверный логин или PIN' : friendlyError(err, 'Не удалось войти'));
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="screen login">
      <Blobs className="screen__blobs" />
      <RedLines />
      <ThemeToggle className="screen__theme" />
      <div className="login__glow" aria-hidden="true" />
      <div className="login__card rl-card rl-card--lg">
        {!any && <span className="rl-eyebrow">{mc ? 'Minecraft' : 'Семейный чат'}</span>}
        <h1 className="login__title">
          Redline <span>Chat</span>
        </h1>

        <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
          <Field
            label={any ? 'Телефон, логин или ник' : mc ? 'Ник' : 'Телефон или логин'}
            name="phone"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={phone}
            onChange={(e) => { setPhone(e.target.value); setNotFound(null); }}
            disabled={busy}
            required
          />
          <PinInput
            label="PIN"
            name="pin"
            labelHint={PIN_HINT}
            value={pin}
            error={error ?? sessionError}
            onChange={(e) => setPin(e.target.value)}
            disabled={busy}
            required
          />
          <Button type="submit" variant="primary" size="lg" block busy={busy} disabled={busy || !phone.trim() || !pinOk(pin)}>
            Войти
          </Button>
          {notFound && !mc && (
            <p className="login__note">Регистрация — по ссылке-приглашению от участника чата</p>
          )}
          {/* регистрация с этого экрана создаёт игрока Minecraft — только на входе Minecraft */}
          {notFound && mc && normalizeLogin(notFound) && (
            <Button variant="secondary" size="lg" block disabled={busy} onClick={() => toRegister(notFound)}>
              Зарегистрироваться?
            </Button>
          )}
          {mc && (
            <Button variant="ghost" size="sm" className="login__link" disabled={busy} onClick={() => { notFound ? toRegister(notFound) : (location.hash = '#/mc'); }}>
              Нет аккаунта? Регистрация
            </Button>
          )}
        </form>
      </div>
      <Waves />
    </main>
  );
}
