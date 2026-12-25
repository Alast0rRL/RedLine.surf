import { useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Modal, toast } from '../../components/ui';
import { clearNativeWaterReminder } from '../../lib/native';
import { RedHeadAuthError, apiError, doAction, type RedHeadItem, type RedHeadVahtaDue } from '../api';

/*
 * Окно подтверждения цинка/воды на вахте поверх экрана RedHead. Сервер отдаёт открытую проверку
 * (vahta_due в /mari/dashboard) после того, как наг уже ушёл в ленту; действия те же, что и у кнопок
 * в ленте (vn:took / vn:drink / vn:skip). item_id = 0 — нажатие вне ленты, сервер сам найдёт запись.
 * Крестик/Esc просто прячет окно до следующего напоминания (новый текст — снова покажем).
 */

const errText = (e: unknown) => apiError(e instanceof Error ? e.message : '', 0);

const firstLine = (items: RedHeadItem[]) => {
  const out = items.find((it) => it.direction !== 'in');
  return out?.text.split('\n')[0]?.trim() || 'Готово';
};

export function VahtaPromptModal({
  client,
  due,
  onDone,
  onHide,
  onAuth,
}: {
  client: MatrixClient;
  due: RedHeadVahtaDue;
  onDone: () => void;
  onHide: () => void;
  onAuth: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  // ошибка — внутри окна: всплывашка оказалась бы под <dialog>
  const [error, setError] = useState<string | null>(null);
  const title = due.kind === 'zinc' ? '💊 Цинк' : '💧 Вода';

  const onAction = (action: string) => {
    if (busy) return;
    void (async () => {
      setBusy(action);
      setError(null);
      try {
        const r = await doAction(client, 0, action);
        if (due.kind === 'water') clearNativeWaterReminder();
        onHide(); // окно уходит сразу, кнопки до этого заблокированы — второй раз не нажать
        toast(firstLine(r.items)); // окна уже нет — всплывашку видно
        onDone();
      } catch (e) {
        if (e instanceof RedHeadAuthError) return onAuth();
        setError(errText(e) || 'Не получилось, попробуйте ещё раз');
        setBusy(null);
      }
    })();
  };

  return (
    <Modal open backCloses onClose={onHide} title={title} className="rh3-meal rh3-vahta">
      <p className="rh3-vahta__text">{due.text}</p>
      <div className="rh3-vahta__actions">
        {due.actions.map((a, i) => (
          <Button
            key={a.action}
            variant={i === 0 ? 'primary' : 'secondary'}
            size="sm"
            disabled={!!busy}
            onClick={() => onAction(a.action)}
          >
            {a.label}
          </Button>
        ))}
      </div>
      {error && (
        <p className="rl-hint rl-hint--error" role="alert" ref={(el) => el?.scrollIntoView({ block: 'nearest' })}>
          {error}
        </p>
      )}
    </Modal>
  );
}
