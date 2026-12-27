import { AppDownload } from '../components/AppDownload';
import { AppVersion } from '../components/AppVersion';
import { Children, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useClient, useMatrix } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { useMyAdmin } from '../hooks/useUserRoles';
import { useSecurityState } from '../hooks/useSecurityState';
import { changePassword, passwordProblem, friendlyError } from '../lib/account';
import { findAdminRoom } from '../lib/admin';
import { isPinUser, PIN_MAX, PIN_MIN, PIN_HINT, pinOk } from '../lib/pin';
import { formatLogin } from '../lib/login';
import { NAME_MAX, nameProblem, removeAvatar, setAvatar, setName } from '../lib/profile';
import { disablePush, enablePush, getPushState, sendTestPush, type PushState } from '../lib/push';
import { switchToPin } from '../lib/switchToPin';
import { getBoundPhone, normalizePhone } from '../lib/phone';
import { Avatar, Button, Card, Field, Icon, Modal, toast, type IconName } from '../components/ui';
import { PinInput } from '../components/PinInput';
import { setThemeMode, useThemeMode, type ThemeMode } from '../lib/theme';
import { setOpenAnimation, useOpenAnimation, type OpenAnimation } from '../lib/openAnimation';
import { PhoneSection } from './PhoneSection';
import { isTgConnected, tgAvailable } from '../tg/client';
import {
  getNotifySound,
  getRingtone,
  NOTIFY_SOUNDS,
  previewSound,
  RINGTONES,
  setNotifySound,
  setRingtone,
} from '../lib/sounds';
import { parseAutoAnswer, setAutoAnswerRaw, useAutoAnswerRaw } from '../lib/autoAnswer';
import { getSoundName, MAX_SOUND_SIZE, saveSound } from '../lib/soundStore';
import { nativeSoundId, nativeSoundsAvailable, syncNativeSound } from '../lib/nativeSounds';
import { installAddon, loginAddons, openAddon, refreshAddons, removeAddon, useAddons } from '../lib/addons';
import { getConfig } from '../config';
import '../styles/sounds.css';

const PUSH_TEXT: Record<PushState, string> = {
  unsupported: 'Этот браузер не умеет присылать уведомления. На iPhone сначала добавьте Redline на экран «Домой»',
  'not-configured': 'Уведомления пока недоступны. Напишите тому, кто вас пригласил',
  denied: 'Уведомления выключены в настройках телефона. Включите их там для Redline',
  off: 'Выключены',
  on: 'Включены',
};

const THEME_OPTIONS: { mode: ThemeMode; label: string }[] = [
  { mode: 'light', label: 'Светлая' },
  { mode: 'dark', label: 'Тёмная' },
  { mode: 'system', label: 'Авто' },
];

const OPEN_ANIM_OPTIONS: { mode: OpenAnimation; label: string }[] = [
  { mode: 'bubble', label: 'Раскрытие' },
  { mode: 'rise', label: 'Подъём' },
];

type SectionKey = 'phone' | 'pin' | 'password';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

function SettingsGroup({ id, title, children }: { id?: string; title: string; children: ReactNode }) {
  const rows = Children.toArray(children);
  if (!rows.length) return null;
  return (
    <Card solid className="settings-card settings-group">
      <h2 className="settings-group__title">{title}</h2>
      <div className="settings-rows" id={id}>{rows}</div>
    </Card>
  );
}

function SettingsRow({
  icon,
  label,
  note,
  value,
  onClick,
  expanded,
  danger,
  children,
}: {
  icon: IconName;
  label: string;
  note?: string;
  value?: ReactNode;
  onClick?: () => void;
  expanded?: boolean;
  danger?: boolean;
  children?: ReactNode;
}) {
  const content = (
    <>
      <span className="settings-row__icon"><Icon name={icon} size={20} /></span>
      <span className="settings-row__label">
        <span>{label}</span>
        {note && <span className="settings-row__note">{note}</span>}
      </span>
      {children ?? (value !== undefined && <span className="settings-row__value">{value}</span>)}
      {onClick && (
        <span className={cx('settings-row__chevron', expanded && 'settings-row__chevron--open')}>
          <Icon name="back" size={18} />
        </span>
      )}
    </>
  );
  const className = cx(
    'settings-row',
    onClick && 'settings-row--button',
    danger && 'settings-row--danger',
    expanded && 'settings-row--expanded',
  );
  return onClick ? (
    <button type="button" className={className} onClick={onClick}>{content}</button>
  ) : (
    <div className={className}>{content}</div>
  );
}

function ThemeRow() {
  const mode = useThemeMode();
  return (
    <SettingsRow icon="contrast" label="Тема">
      <div className="segmented segmented--compact" role="group" aria-label="Тема оформления">
        {THEME_OPTIONS.map((o) => (
          <button key={o.mode} type="button" aria-pressed={o.mode === mode} onClick={() => setThemeMode(o.mode)}>
            {o.label}
          </button>
        ))}
      </div>
    </SettingsRow>
  );
}

function OpenAnimRow() {
  const mode = useOpenAnimation();
  return (
    <SettingsRow icon="chevronUp" label="Анимация открытия чата (временно)">
      <div className="segmented segmented--compact" role="group" aria-label="Анимация открытия чата">
        {OPEN_ANIM_OPTIONS.map((o) => (
          <button key={o.mode} type="button" aria-pressed={o.mode === mode} onClick={() => setOpenAnimation(o.mode)}>
            {o.label}
          </button>
        ))}
      </div>
    </SettingsRow>
  );
}

function PushRow() {
  const client = useClient();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    void getPushState(client).then(setState);
  }, [client]);

  const toggle = async () => {
    setBusy(true);
    try {
      setState(state === 'on' ? await disablePush(client) : await enablePush(client));
    } catch (e) {
      console.error(e);
      toast(friendlyError(e, 'Не удалось включить уведомления. Попробуйте ещё раз'), { variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      await sendTestPush();
      toast('Проверочное уведомление отправлено', { variant: 'success' });
    } catch (e) {
      console.error(e);
      toast(friendlyError(e, 'Не удалось отправить проверочное уведомление'), { variant: 'error' });
    } finally {
      setTesting(false);
    }
  };

  const available = state === 'on' || state === 'off';

  return (
    <SettingsRow icon="bell" label="Уведомления" note={state && !available ? PUSH_TEXT[state] : undefined}>
      {state === 'on' && (
        <Button variant="ghost" size="sm" busy={testing} disabled={testing || busy} onClick={() => void test()}>
          Проверить
        </Button>
      )}
      <button
        type="button"
        role="switch"
        className="rl-switch"
        aria-label="Уведомления"
        aria-checked={state === 'on'}
        disabled={!available || busy}
        onClick={() => void toggle()}
      />
    </SettingsRow>
  );
}

type SoundKind = 'ringtone' | 'notify' | 'mari';

/** Звук RedHead выбирается только в Android-приложении: в браузере у уведомлений RedHead свой звук не задать. */
const REDHEAD_SOUNDS: { id: string; label: string }[] = [
  { id: 'mari', label: 'RedHead' },
  ...NOTIFY_SOUNDS,
];

function soundOptions(kind: SoundKind) {
  return kind === 'ringtone' ? RINGTONES : kind === 'mari' ? REDHEAD_SOUNDS : NOTIFY_SOUNDS;
}

function currentSoundId(kind: SoundKind): string {
  if (kind === 'mari') return nativeSoundId('mari') ?? 'mari';
  return kind === 'ringtone' ? getRingtone() : getNotifySound();
}

function chooseSound(kind: SoundKind, id: string) {
  if (kind === 'ringtone') setRingtone(id as ReturnType<typeof getRingtone>);
  else if (kind === 'notify') setNotifySound(id as ReturnType<typeof getNotifySound>);
  // в приложении тот же выбор — звук системных уведомлений (каналы Android)
  void syncNativeSound(kind, id).then(
    (ok) => { if (!ok && kind === 'mari') toast('Не удалось сменить звук', { variant: 'error' }); },
    () => toast('Не удалось передать звук в приложение', { variant: 'error' }),
  );
}

function soundLabel(kind: SoundKind, id: string): string {
  const opt = soundOptions(kind).find((o) => o.id === id);
  const base = opt?.label ?? id;
  if (id === 'custom') {
    const name = getSoundName(kind);
    return name ? `${base}: ${name}` : base;
  }
  return base;
}

function SoundPickerModal({
  kind,
  open,
  onClose,
}: {
  kind: SoundKind;
  open: boolean;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(() => currentSoundId(kind));
  const [previewing, setPreviewing] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const timerRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const options = soundOptions(kind);
  const title = kind === 'ringtone' ? 'Мелодия звонка' : kind === 'mari' ? 'Звук RedHead' : 'Звук уведомлений';

  const stopPreview = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    stopRef.current?.();
    stopRef.current = null;
    setPreviewing(null);
  };

  useEffect(() => {
    if (open) setSelected(currentSoundId(kind));
    else stopPreview();
  }, [open, kind]);

  useEffect(() => () => stopPreview(), []);

  const close = () => {
    stopPreview();
    onClose();
  };

  const pick = (id: string) => {
    chooseSound(kind, id);
    setSelected(id);
    close();
  };

  const onPreview = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (previewing === id) {
      stopPreview();
      return;
    }
    stopPreview();
    try {
      const stop = previewSound(kind, id);
      stopRef.current = stop;
      setPreviewing(id);
      timerRef.current = window.setTimeout(() => {
        stop();
        if (stopRef.current === stop) {
          stopRef.current = null;
          setPreviewing(null);
        }
        timerRef.current = null;
      }, 3000);
    } catch (err) {
      console.error(err);
      toast('Не удалось воспроизвести звук', { variant: 'error' });
    }
  };

  const onFile = async (file: File | undefined) => {
    if (fileRef.current) fileRef.current.value = '';
    if (!file) return;
    if (!file.type.startsWith('audio/')) {
      toast('Выберите аудиофайл', { variant: 'error' });
      return;
    }
    if (file.size > MAX_SOUND_SIZE) {
      toast('Файл слишком большой (максимум 3 МБ)', { variant: 'error' });
      return;
    }
    try {
      await saveSound(kind, file);
      chooseSound(kind, 'custom');
      setSelected('custom');
      close();
    } catch (err) {
      console.error(err);
      toast(friendlyError(err, 'Не удалось сохранить звук'), { variant: 'error' });
    }
  };

  return (
    <Modal open={open} onClose={close} title={title}>
      <div className="sound-picker" role="radiogroup" aria-label={title}>
        {options.map((opt) => {
          const active = selected === opt.id;
          const isNone = opt.id === 'none';
          const note = opt.id === 'custom' ? getSoundName(kind) || 'Выбрать аудиофайл' : undefined;
          return (
            <div key={opt.id} className={cx('sound-option', active && 'sound-option--active')}>
              <button
                type="button"
                className="sound-option__radio"
                role="radio"
                aria-checked={active}
                aria-label={opt.label}
                onClick={() => {
                  if (opt.id === 'custom') fileRef.current?.click();
                  else pick(opt.id);
                }}
              />
              <button
                type="button"
                className="sound-option__body"
                onClick={() => {
                  if (opt.id === 'custom') fileRef.current?.click();
                  else pick(opt.id);
                }}
              >
                <span className="sound-option__label">{opt.label}</span>
                {note && <span className="sound-option__note">{note}</span>}
              </button>
              {!isNone && (
                <button
                  type="button"
                  className="sound-option__preview"
                  aria-label={previewing === opt.id ? `Остановить: ${opt.label}` : `Прослушать: ${opt.label}`}
                  aria-pressed={previewing === opt.id}
                  onClick={(e) => onPreview(e, opt.id)}
                >
                  {previewing === opt.id ? '■' : '▶'}
                </button>
              )}
            </div>
          );
        })}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="audio/*"
        hidden
        onChange={(e) => void onFile(e.target.files?.[0])}
      />
    </Modal>
  );
}

function SoundsGroup() {
  const [openKind, setOpenKind] = useState<SoundKind | null>(null);
  const [, refresh] = useState(0);

  const close = () => {
    setOpenKind(null);
    refresh((v) => v + 1);
  };

  return (
    <SettingsGroup title="Звуки">
      <SettingsRow
        icon="phone"
        label="Мелодия звонка"
        value={soundLabel('ringtone', getRingtone())}
        onClick={() => setOpenKind('ringtone')}
      />
      <SettingsRow
        icon="music"
        label="Звук уведомлений"
        value={soundLabel('notify', getNotifySound())}
        onClick={() => setOpenKind('notify')}
      />
      {nativeSoundsAvailable() && (
        <SettingsRow
          icon="music"
          label="Звук RedHead"
          value={soundLabel('mari', currentSoundId('mari'))}
          onClick={() => setOpenKind('mari')}
        />
      )}
      <SoundPickerModal kind="ringtone" open={openKind === 'ringtone'} onClose={close} />
      <SoundPickerModal kind="mari" open={openKind === 'mari'} onClose={close} />
      <SoundPickerModal kind="notify" open={openKind === 'notify'} onClose={close} />
    </SettingsGroup>
  );
}

function HomeScreenGroup() {
  const raw = useAutoAnswerRaw();
  const [draft, setDraft] = useState(raw);

  useEffect(() => {
    setDraft(raw);
  }, [raw]);

  const commit = () => {
    if (draft !== raw) setAutoAnswerRaw(draft);
  };

  const ids = parseAutoAnswer(draft);

  return (
    <SettingsGroup title="Домашний экран">
      <div className="settings-row" style={{ display: 'grid', gap: 8, alignItems: 'start' }}>
        <div className="settings-row__label">
          <span>Доверенные ID</span>
          <span className="settings-row__note">
            Только для экрана дома: приглашения в личку от этих Matrix ID принимаются сами. Звонки сами не принимаются — связь с домом идёт через Home.
          </span>
        </div>
        <input
          className="rl-input"
          type="text"
          value={draft}
          placeholder="@user:redline.surf"
          aria-label="Доверенные Matrix ID"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
        <span className="settings-row__note">
          {ids.length ? `Распознано ID: ${ids.length}` : 'ID не заданы'}
        </span>
      </div>
    </SettingsGroup>
  );
}

function AdminGroup() {
  const client = useClient();
  const admin = useMyAdmin();
  const [adminRoom, setAdminRoom] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    findAdminRoom(client)
      .then((roomId) => {
        if (alive) setAdminRoom(roomId);
      })
      .catch(() => {
        if (alive) setAdminRoom(null);
      });
    return () => {
      alive = false;
    };
  }, [client]);

  return (
    <SettingsGroup title="Администрирование">
      {adminRoom && <SettingsRow icon="users" label="Люди" onClick={() => navigate.people()} />}
      {admin && <SettingsRow icon="shield" label="Роли" onClick={() => navigate.roles()} />}
    </SettingsGroup>
  );
}

function AddonsGroup() {
  const client = useClient();
  const owner = getConfig().mariOwner;
  const isOwner = !!owner && client.getUserId() === owner;
  const state = useAddons(isOwner);

  if (!state) return null;
  const visible = state.store === 'ok'
    || state.installed.length > 0
    || (isOwner && (state.store === 'auth' || state.store === 'loading'));
  if (!visible) return null;

  const ids = [...new Set([...state.available, ...state.installed].map((a) => a.id))];

  return (
    <SettingsGroup title="Дополнения">
      {state.store === 'loading' && <SettingsRow icon="clock" label="Загружаю список…" />}
      {state.store === 'auth' && isOwner && (
        <SettingsRow icon="shield" label="Войти в Redline ID" note="Дополнения выдаёт только сервер и только владельцу" onClick={loginAddons} />
      )}
      {state.store === 'error' && (
        <SettingsRow icon="alert" label="Не удалось загрузить список" note={state.error ?? undefined} value="Повторить" onClick={refreshAddons} />
      )}
      {state.store === 'ok' && state.error && <SettingsRow icon="alert" label={state.error} />}
      {ids.flatMap((id) => {
        const available = state.available.find((a) => a.id === id);
        const installed = state.installed.find((a) => a.id === id);
        const name = available?.name ?? installed!.name;
        const note = available?.description || (installed && !installed.valid ? 'Повреждено — переустановите' : '');
        let value: string | undefined;
        let onClick: (() => void) | undefined;
        if (state.busy === id) {
          value = 'Устанавливаю…';
        } else if (installed?.valid) {
          const update = !!available && available.version > installed.version;
          value = update ? 'Обновить' : 'Открыть';
          onClick = update ? () => installAddon(id) : () => openAddon(id);
        } else if (available) {
          value = 'Установить';
          onClick = () => installAddon(id);
        }
        const rows = [
          <SettingsRow key={id} icon={installed ? 'check' : 'download'} label={name} note={note || undefined} value={value} onClick={onClick} />,
        ];
        if (installed) {
          rows.push(
            <SettingsRow
              key={`${id}:remove`}
              icon="trash"
              label={`Удалить «${name}»`}
              danger
              onClick={() => {
                if (window.confirm(`Удалить «${name}»?`)) removeAddon(id);
              }}
            />,
          );
        }
        return rows;
      })}
    </SettingsGroup>
  );
}

/** Вход по паролю → вход по номеру и PIN. Секретных фраз больше нет. */
function SwitchToPinSection() {
  const client = useClient();
  const { logout } = useMatrix();
  const [state] = useSecurityState(client);
  // номер уже привязан (переход сделан на другом устройстве или админом на сервере): здесь только перевойти
  const [boundMask, setBoundMask] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const token = client.getAccessToken();
    if (!token) return setBoundMask(null);
    let alive = true;
    getBoundPhone(token).then((m) => alive && setBoundMask(m), () => alive && setBoundMask(null));
    return () => {
      alive = false;
    };
  }, [client]);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setPassword('');
    setPhone('');
    setPin('');
    setPin2('');
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return setError('Введите пароль от входа');
    if (!normalizePhone(phone)) return setError('Проверьте номер');
    if (!pinOk(pin)) return setError(`PIN — ${PIN_HINT.toLowerCase()}`);
    if (pin !== pin2) return setError('PIN не совпадает');
    setError(null);
    setBusy(true);
    try {
      await switchToPin(client, { password, phone, pin });
      toast('Готово: теперь вход по номеру и PIN', { variant: 'success' });
      setBusy(false);
      setOpen(false);
      navigate.list();
    } catch (err) {
      setError(friendlyError(err, 'Что-то пошло не так. Попробуйте ещё раз'));
      setBusy(false);
    }
  };

  if (boundMask) {
    return (
      <Card solid className="settings-card">
        <h2 className="settings-card__title"><Icon name="shield" size={18} /> Вход по номеру и PIN</h2>
        <p className="settings-card__text">
          Вход по номеру {boundMask} и PIN уже настроен, пароль больше не действует. Выйдите и войдите по номеру и PIN.
        </p>
        <Button variant="primary" onClick={() => void logout()}>Выйти и войти по номеру</Button>
      </Card>
    );
  }

  const lost = state === 'needs-unlock';

  return (
    <Card solid className="settings-card">
      <h2 className="settings-card__title"><Icon name="shield" size={18} /> Вход по номеру и PIN</h2>
      <p className="settings-card__text">
        Как у всех: номер телефона и PIN из {PIN_MIN}–{PIN_MAX} цифр. Пароль и секретная фраза больше не понадобятся,
        переписка откроется на любом устройстве по номеру и PIN.
      </p>
      {lost && (
        <p className="settings-card__text">
          На этом устройстве старые сообщения закрыты. Если перейти отсюда, они пропадут. Лучше сделать это там, где переписка открыта.
        </p>
      )}
      <Button variant="primary" disabled={state === 'checking' || state === 'unavailable'} onClick={() => setOpen(true)}>
        Перейти на номер и PIN
      </Button>

      <Modal open={open} onClose={close} title="Вход по номеру и PIN">
        <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
          <Field label="Текущий пароль" name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={busy} />
          <Field label="Номер телефона" name="phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="+7 900 123-45-67" value={phone} onChange={(e) => setPhone(e.target.value)} disabled={busy} />
          <PinInput label="Новый PIN" name="pin" hint={`${PIN_HINT}. Запомните его`} value={pin} onChange={(e) => setPin(e.target.value)} disabled={busy} />
          <PinInput label="PIN ещё раз" name="pin2" value={pin2} onChange={(e) => setPin2(e.target.value)} disabled={busy} />
          {lost && <p className="rl-hint rl-hint--error">Старые сообщения на этом устройстве пропадут.</p>}
          {error && <p className="rl-hint rl-hint--error" role="alert">{error}</p>}
          <Button type="submit" variant="primary" size="lg" block busy={busy}>Перейти</Button>
        </form>
      </Modal>
    </Card>
  );
}

function PasswordSection() {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [logoutOthers, setLogoutOthers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const close = () => {
    setOpen(false);
    setCurrent('');
    setNext('');
    setLogoutOthers(false);
    setErrors({});
    setBusy(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (!current) local.current = 'Введите нынешний пароль';
    const problem = passwordProblem(next);
    if (problem) local.next = problem;
    setErrors(local);
    if (Object.keys(local).length) return;

    setBusy(true);
    try {
      await changePassword(client, current, next, logoutOthers);
      toast('Пароль изменён', { variant: 'success' });
      close();
    } catch (err) {
      setErrors({ current: friendlyError(err, 'Не удалось сменить пароль') });
      setBusy(false);
    }
  };

  return (
    <Card solid className="settings-card">
      <h2 className="settings-card__title"><Icon name="lock" size={18} /> Пароль</h2>
      <p className="settings-card__text">Пароль нужен для входа. Старые сообщения на новом телефоне открываются по номеру телефона.</p>
      <Button variant="outline" onClick={() => setOpen(true)}>Сменить пароль</Button>
      <Modal open={open} onClose={close} title="Сменить пароль">
        <form className="stack" onSubmit={submit}>
          <Field
            label="Текущий пароль"
            name="current"
            type="password"
            autoComplete="current-password"
            value={current}
            error={errors.current ?? null}
            onChange={(e) => setCurrent(e.target.value)}
          />
          <Field
            label="Новый пароль"
            name="next"
            type="password"
            autoComplete="new-password"
            value={next}
            error={errors.next ?? null}
            onChange={(e) => setNext(e.target.value)}
            hint="Не меньше 8 символов"
          />
          <label className="check-row">
            <input type="checkbox" checked={logoutOthers} onChange={(e) => setLogoutOthers(e.target.checked)} />
            <span>Выйти на других устройствах</span>
          </label>
          {logoutOthers && <p>На других устройствах придётся войти заново, а для старых сообщений понадобится номер телефона.</p>}
          <Button type="submit" variant="primary" size="lg" block busy={busy}>Сохранить</Button>
        </form>
      </Modal>
    </Card>
  );
}

/** Имя и фото: их видят все. */
function ProfileSection({ fallbackName }: { fallbackName: string }) {
  const client = useClient();
  const userId = client.getUserId()!;
  const me = client.getUser(userId);
  const [name, setNameState] = useState(me?.displayName ?? '');
  const [avatar, setAvatarState] = useState<string | null>(me?.avatarUrl ?? null);
  const [draft, setDraft] = useState(name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const edited = useRef(false);

  // в кеше клиента профиль бывает неполным: берём с сервера
  useEffect(() => {
    let alive = true;
    client.getProfileInfo(userId).then(
      (p) => {
        if (!alive) return;
        setNameState(p.displayname ?? '');
        if (!edited.current) setDraft(p.displayname ?? '');
        setAvatarState(p.avatar_url || null);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [client, userId]);

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    const problem = nameProblem(draft);
    setNameError(problem);
    if (problem) return;
    setSavingName(true);
    try {
      await setName(client, draft);
      setNameState(draft.trim());
      setDraft(draft.trim());
      edited.current = false;
      toast('Имя сохранено', { variant: 'success' });
    } catch (err) {
      setNameError(friendlyError(err, 'Не удалось сохранить имя'));
    } finally {
      setSavingName(false);
    }
  };

  const pickPhoto = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = '';
    if (!file) return;
    setPhotoBusy(true);
    try {
      await setAvatar(client, file);
      const p = await client.getProfileInfo(userId).catch(() => null);
      setAvatarState(p?.avatar_url || null);
      toast('Фото обновлено', { variant: 'success' });
    } catch (err) {
      toast(friendlyError(err, 'Не удалось загрузить фото'), { variant: 'error' });
    } finally {
      setPhotoBusy(false);
    }
  };

  const dropPhoto = async () => {
    setPhotoBusy(true);
    try {
      await removeAvatar(client);
      setAvatarState(null);
    } catch (err) {
      toast(friendlyError(err, 'Не удалось убрать фото'), { variant: 'error' });
    } finally {
      setPhotoBusy(false);
    }
  };

  const shown = name || fallbackName;
  const changed = draft.trim() !== name;

  return (
    <Card solid className="settings-card profile-card">
      <div className="profile">
        <div className="profile__photo">
          <button
            type="button"
            className="profile__avatar"
            aria-label={avatar ? 'Сменить фото' : 'Добавить фото'}
            disabled={photoBusy}
            onClick={() => fileInput.current?.click()}
          >
            <Avatar client={client} name={shown} seed={userId} mxc={avatar} size="xl" />
            <span className="profile__badge" aria-hidden="true">
              {photoBusy ? <span className="rl-spinner" /> : <Icon name="image" size={16} />}
            </span>
          </button>
          <input ref={fileInput} type="file" accept="image/*" hidden onChange={(e) => void pickPhoto(e.target.files?.[0])} />
        </div>
        <form className="profile__form" onSubmit={saveName} noValidate>
          <Field
            className="profile-name"
            label="Имя"
            name="displayname"
            autoComplete="nickname"
            maxLength={NAME_MAX}
            value={draft}
            error={nameError}
            disabled={savingName}
            onChange={(e) => {
              edited.current = true;
              setDraft(e.target.value);
              setNameError(null);
            }}
            suffix={changed ? (
              <Button type="submit" variant="primary" size="sm" icon aria-label="Сохранить имя" busy={savingName} disabled={savingName}>
                <Icon name="check" size={18} />
              </Button>
            ) : null}
          />
          <div className="profile__lines">
            {userId && <span className="profile__id">{formatLogin(userId)}</span>}
            {avatar && (
              <button type="button" className="profile__remove-photo" disabled={photoBusy} onClick={() => void dropPhoto()}>
                Убрать фото
              </button>
            )}
          </div>
        </form>
      </div>
    </Card>
  );
}

export function Settings() {
  const client = useClient();
  const { logout } = useMatrix();
  const me = client.getUser(client.getUserId()!);
  const [confirm, setConfirm] = useState(false);
  const [expanded, setExpanded] = useState<SectionKey | null>(null);
  const pin = isPinUser(client.getUserId());
  const name = me?.displayName ?? (pin ? 'Вы' : client.getUserId()!);
  const toggle = (key: SectionKey) => setExpanded((current) => (current === key ? null : key));
  const openPassword = () => {
    setExpanded('password');
    document.getElementById('settings-account')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <section className="pane pane--room" aria-label="Настройки">
      <header className="topbar topbar--room topbar--page">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.list()}><Icon name="back" /></Button>
        <span className="topbar__title"><span className="topbar__name">Настройки</span></span>
      </header>
      <div className="settings settings--wide">
        <ProfileSection fallbackName={name} />

        <div className="settings-tiles">
        <SettingsGroup title="Общие">
          <PushRow />
          <ThemeRow />
          <OpenAnimRow />
          {tgAvailable() && (
            <SettingsRow icon="plane" label="Telegram" value={isTgConnected() ? 'Подключён' : 'Подключить'} onClick={() => navigate.tgConnect()} />
          )}
        </SettingsGroup>

        <SoundsGroup />

        <HomeScreenGroup />

        <SettingsGroup id="settings-account" title="Аккаунт">
          {pin && (
            <>
              <SettingsRow icon="phone" label="Вход по номеру" expanded={expanded === 'phone'} onClick={() => toggle('phone')} />
              {expanded === 'phone' && <div className="settings-expand"><PhoneSection /></div>}
            </>
          )}
          {!pin && (
            <>
              <SettingsRow icon="shield" label="Вход по номеру и PIN" expanded={expanded === 'pin'} onClick={() => toggle('pin')} />
              {expanded === 'pin' && <div className="settings-expand"><SwitchToPinSection /></div>}
              <SettingsRow icon="lock" label="Пароль и безопасность" expanded={expanded === 'password'} onClick={() => toggle('password')} />
              {expanded === 'password' && <div className="settings-expand"><PasswordSection /></div>}
            </>
          )}
        </SettingsGroup>

        <AdminGroup />

        <AddonsGroup />

        <Card solid className="settings-card settings-logout">
          <button type="button" className="settings-row settings-row--button settings-row--danger" onClick={() => setConfirm(true)}>
            <span className="settings-row__icon"><Icon name="logout" size={20} /></span>
            <span className="settings-row__label">Выйти</span>
            <span className="settings-row__chevron"><Icon name="back" size={18} /></span>
          </button>
          {!pin && (
            <>
              <button type="button" className="settings__devices-link" onClick={openPassword}>Выйти на других устройствах</button>
              <p className="settings__device">Устройство: <code>{client.getDeviceId()}</code></p>
            </>
          )}
        </Card>
        </div>
        <AppDownload className="settings__app" />
        <AppVersion />
      </div>
      <Modal
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Выйти?"
        actions={
          <>
            <Button variant="primary" size="lg" onClick={() => void logout()}>Выйти</Button>
            <Button variant="ghost" size="lg" data-rl-close>Отмена</Button>
          </>
        }
      >
        <p>{pin ? 'Чтобы войти снова, понадобится PIN.' : 'Чтобы войти снова, понадобится пароль.'}</p>
      </Modal>
    </section>
  );
}
