import { useEffect, useId, useState } from 'react';
import { useClient } from '../state/MatrixContext';
import { useMyAdmin } from '../hooks/useUserRoles';
import { friendlyError } from '../lib/account';
import { createMemberInvite, formatJoinLink, loadInviteOverview, revokeMemberInvite, type GuestInvite } from '../lib/guestInvites';
import { Button, Icon, Modal, toast } from './ui';
import { QrCode } from './QrCode';

/** Может ли человек приглашать: администратор или не гость. */
export function useCanInvite(): boolean {
  const client = useClient();
  const admin = useMyAdmin();
  const accessToken = client.getAccessToken();
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (!accessToken) {
      setAllowed(false);
      return;
    }
    if (admin) {
      setAllowed(true);
      return;
    }
    let alive = true;
    loadInviteOverview(accessToken)
      .then((r) => alive && setAllowed(!r.guest))
      .catch(() => alive && setAllowed(true));
    return () => {
      alive = false;
    };
  }, [admin, accessToken]);
  return allowed;
}

/** Свой текст приглашения — в account data, чтобы был один на всех устройствах человека. */
const TEXT_DATA_TYPE = 'surf.redline.invite-text';
const TEXT_MAX = 300;
const DEFAULT_TEXT = 'Заходи в Redline Chat';

function shortLink(link: string): string {
  const bare = link.replace(/^https?:\/\//, '');
  return bare.length > 34 ? `${bare.slice(0, 33)}…` : bare;
}

export function InviteModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const client = useClient();
  const accessToken = client.getAccessToken();
  const textId = useId();
  const [text, setText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const [showQr, setShowQr] = useState(false);
  const [invites, setInvites] = useState<GuestInvite[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = async () => {
    if (!accessToken) return;
    const overview = await loadInviteOverview(accessToken);
    setInvites(overview.invites);
  };

  useEffect(() => {
    if (!open) return;
    const stored = (client.getAccountData(TEXT_DATA_TYPE as never)?.getContent() as { text?: unknown } | undefined)?.text;
    const initial = typeof stored === 'string' ? stored.slice(0, TEXT_MAX) : '';
    setText(initial);
    setSavedText(initial);
    refresh().catch(() => toast('Не удалось загрузить приглашения. Попробуйте ещё раз', { variant: 'error' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = () => {
    if (busy) return;
    onClose();
    setLink(null);
    setShowQr(false);
  };

  /** Ссылка создаётся при первом действии и живёт, пока окно открыто: повторная отправка — та же ссылка. */
  const ensureLink = async (): Promise<string | null> => {
    if (link) return link;
    try {
      const created = await createMemberInvite(client);
      const fresh = formatJoinLink(created.token);
      setLink(fresh);
      void refresh().catch(() => undefined);
      return fresh;
    } catch (e) {
      toast(friendlyError(e, 'Не удалось создать ссылку. Попробуйте ещё раз'), { variant: 'error' });
      return null;
    }
  };

  const rememberText = () => {
    const value = text.trim();
    if (value === savedText.trim()) return;
    setSavedText(value);
    client.setAccountData(TEXT_DATA_TYPE as never, { text: value } as never).catch(() => undefined);
  };

  const message = (url: string) => `${text.trim() || DEFAULT_TEXT}\n${url}`;

  const copyMessage = async (url: string, note: string) => {
    try {
      await navigator.clipboard.writeText(message(url));
      toast(note, { variant: 'success' });
    } catch {
      toast('Не получилось скопировать. Нажмите «QR-код» и скопируйте ссылку вручную', { variant: 'error' });
    }
  };

  const send = async () => {
    if (busy) return;
    setBusy('send');
    rememberText();
    try {
      const url = await ensureLink();
      if (!url) return;
      if (typeof navigator.share !== 'function') {
        await copyMessage(url, 'Текст со ссылкой скопирован. Вставьте его в Telegram');
        return;
      }
      try {
        // всё в text: тогда в мессенджер уходит ровно «текст + ссылка», без подписи от системы
        await navigator.share({ text: message(url) });
      } catch (e) {
        const name = (e as Error).name;
        if (name === 'AbortError') return;
        // браузер не дал открыть меню после ожидания сети — отдаём текст через буфер
        await copyMessage(url, 'Текст со ссылкой скопирован. Вставьте его в Telegram');
      }
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    if (busy) return;
    setBusy('copy');
    rememberText();
    try {
      const url = await ensureLink();
      if (url) await copyMessage(url, 'Скопировано');
    } finally {
      setBusy(null);
    }
  };

  const toggleQr = async () => {
    if (showQr) {
      setShowQr(false);
      return;
    }
    if (busy) return;
    setBusy('qr');
    try {
      if (await ensureLink()) setShowQr(true);
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (invite: GuestInvite) => {
    setBusy(`revoke:${invite.token}`);
    try {
      await revokeMemberInvite(client, invite.token);
      if (link === formatJoinLink(invite.token)) {
        setLink(null);
        setShowQr(false);
      }
      await refresh();
      toast('Ссылка отозвана', { variant: 'success' });
    } catch (e) {
      toast(friendlyError(e, 'Не удалось отозвать ссылку. Попробуйте ещё раз'), { variant: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const show = (invite: GuestInvite) => {
    setLink(formatJoinLink(invite.token));
    setShowQr(true);
  };

  const inviteTitle = (invite: GuestInvite) =>
    invite.label || `Ссылка от ${new Date(invite.createdAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}`;

  return (
    <Modal open={open} onClose={close} title="Пригласить" className="invite-sheet">
      <div className="stack">
        <p className="invite-sheet__lead">Логин и PIN человек выберет сам, когда откроет ссылку</p>

        <label className="rl-field" htmlFor={textId}>
          <span className="rl-field__label-row">
            <span className="rl-label">Текст приглашения</span>
          </span>
          <textarea
            id={textId}
            className="rl-input invite-sheet__text"
            rows={3}
            maxLength={TEXT_MAX}
            value={text}
            placeholder={DEFAULT_TEXT}
            onChange={(e) => setText(e.target.value)}
            onBlur={rememberText}
          />
          <span className="invite-sheet__meta">
            <span>Ссылка добавится в конце сама</span>
            <span>{text.length}/{TEXT_MAX}</span>
          </span>
        </label>

        <Button variant="primary" busy={busy === 'send'} disabled={!!busy && busy !== 'send'} onClick={() => void send()}>
          <Icon name="send" size={18} /> Отправить
        </Button>
        <div className="invite-sheet__row">
          <Button variant="secondary" busy={busy === 'copy'} disabled={!!busy && busy !== 'copy'} onClick={() => void copy()}>
            <Icon name="copy" size={18} /> Копировать
          </Button>
          <Button variant="secondary" busy={busy === 'qr'} disabled={!!busy && busy !== 'qr'} onClick={() => void toggleQr()} aria-expanded={showQr}>
            {showQr ? 'Скрыть QR' : 'QR-код'}
          </Button>
        </div>

        {showQr && link && (
          <div className="invite-sheet__qr">
            <QrCode value={link} />
            <code className="invite-sheet__link" title={link}>{shortLink(link)}</code>
          </div>
        )}

        <p className="invite-sheet__note">
          <Icon name="lock" size={16} /> По ссылке можно зарегистрироваться один раз. Отправляйте её только тому, кого зовёте.
        </p>

        {invites.length > 0 && (
          <div className="stack">
            <p className="settings-group__title">Мои приглашения</p>
            <ul className="people-list">
              {invites.map((invite) => (
                <li className="people-row" key={invite.token}>
                  <span className="people-row__main">
                    <span className="people-row__name">{inviteTitle(invite)}</span>
                    <span className="people-row__meta">
                      до {new Date(invite.expiresAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}
                    </span>
                  </span>
                  <span className="people-row__actions">
                    <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => show(invite)}>Показать</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      busy={busy === `revoke:${invite.token}`}
                      disabled={!!busy}
                      onClick={() => void revoke(invite)}
                    >
                      Отозвать
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
