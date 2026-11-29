/**
 * Кнопки ботов: инлайн-клавиатура под сообщением и обычная (reply) клавиатура над полем ввода.
 * Протокол знают только backend.pressButton и маппинг в ChatButton.
 */
import { memo, useState } from 'react';
import { Button, Modal, toast } from '../components/ui';
import type { ChatBackend, ChatButton, ChatMessage, ChatReplyKeyboard } from './types';
import './keyboard.css';

function openUrl(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

function btnClass(b: ChatButton, extra = '') {
  return `kb-btn${b.tone ? ` kb-btn--${b.tone}` : ''}${b.kind === 'unsupported' ? ' is-unsupported' : ''}${extra}`;
}

function KindMark({ b }: { b: ChatButton }) {
  if (b.kind === 'url') return <span className="kb-btn__mark" aria-hidden="true">↗</span>;
  if (b.kind === 'copy') return <span className="kb-btn__mark" aria-hidden="true">⧉</span>;
  return null;
}

/** Ряды инлайн-кнопок под пузырём бота. */
export const ChatInlineKeyboard = memo(function ChatInlineKeyboard({ backend, m }: { backend: ChatBackend; m: ChatMessage }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const rows = m.buttons;
  if (!rows?.length) return null;

  const press = async (b: ChatButton, r: number, c: number) => {
    if (b.kind === 'url' && b.url) return openUrl(b.url);
    if (b.kind === 'copy') {
      try {
        await navigator.clipboard.writeText(b.copyText ?? b.text);
        toast('Скопировано');
      } catch {
        toast('Не удалось скопировать', { variant: 'error' });
      }
      return;
    }
    if (b.kind !== 'callback' || !backend.pressButton || busy) return;
    const key = `${r}:${c}`;
    setBusy(key);
    try {
      const a = await backend.pressButton(m, r, c);
      if (a?.url) openUrl(a.url);
      if (a?.text) {
        if (a.alert) setAlert(a.text);
        else toast(a.text);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Бот не ответил', { variant: 'error' });
    } finally {
      setBusy((cur) => (cur === key ? null : cur));
    }
  };

  return (
    <div className="kb-inline" role="group" aria-label="Кнопки бота">
      {rows.map((row, r) => (
        <div key={r} className="kb-row">
          {row.map((b, c) => {
            const off = b.kind === 'unsupported' || (b.kind === 'callback' && !backend.pressButton) || b.kind === 'text';
            const loading = busy === `${r}:${c}`;
            return (
              <button
                key={c}
                type="button"
                className={btnClass(b, loading ? ' is-busy' : '')}
                disabled={off}
                aria-busy={loading || undefined}
                title={off ? b.hint : b.kind === 'url' ? b.url : undefined}
                onClick={() => void press(b, r, c)}
              >
                <span className="kb-btn__text">{b.text}</span>
                <KindMark b={b} />
                {loading && <span className="kb-btn__spin" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      ))}
      <Modal
        open={alert !== null}
        onClose={() => setAlert(null)}
        title={m.senderName || 'Бот'}
        actions={<Button variant="primary" onClick={() => setAlert(null)}>OK</Button>}
      >
        <p className="kb-alert">{alert}</p>
      </Modal>
    </div>
  );
});

/** Обычная клавиатура бота: нажатие отправляет текст кнопки. */
export function ChatReplyKeyboardView({ kb, onPress }: { kb: ChatReplyKeyboard; onPress: (b: ChatButton) => void }) {
  return (
    <div className={`kb-reply${kb.resize ? '' : ' kb-reply--tall'}`} role="group" aria-label="Клавиатура бота">
      {kb.rows.map((row, r) => (
        <div key={r} className="kb-row">
          {row.map((b, c) => (
            <button
              key={c}
              type="button"
              className={btnClass(b)}
              disabled={b.kind !== 'text'}
              title={b.kind !== 'text' ? b.hint : undefined}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => onPress(b)}
            >
              <span className="kb-btn__text">{b.text}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
