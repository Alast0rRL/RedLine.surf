/**
 * Отправка: пузырь своего сообщения вылетает из поля ввода и встаёт на место в ленте
 * (как в iMessage/Telegram). Поле ввода запоминает, откуда полетит текст, лента —
 * когда появится новый свой пузырь — пускает его копию из этой точки, а настоящий
 * показывает, когда копия долетит.
 */
import { reducedMotion } from './motion';

type Origin = { left: number; bottom: number; at: number };
let origin: Origin | null = null;

/** Текущий полёт: пузырь в ленте, который ждёт копию. */
let flight: { msg: HTMLElement } | null = null;

const bubbleOf = (msg: HTMLElement) => msg.querySelector<HTMLElement>('.bubble');

/** Поле ввода: запомнить, откуда вылетит отправленный текст. */
export function markSendOrigin(input: HTMLElement): void {
  const r = input.getBoundingClientRect();
  origin = { left: r.left, bottom: r.bottom, at: performance.now() };
}

/**
 * Лента, после каждой отрисовки: пока копия летит, настоящий пузырь должен быть скрыт.
 * Сервер подтверждает сообщение новым id — React пересоздаёт строку, и новая появлялась
 * видимой посреди полёта: на экране мелькали два пузыря. Здесь прячем и пересозданную.
 */
export function holdFlightTarget(root: HTMLElement): void {
  if (!flight || flight.msg.isConnected) return;
  const own = root.querySelectorAll<HTMLElement>('.msg.msg--own');
  const msg = own[own.length - 1];
  if (!msg) return;
  msg.dataset.flown = '1';
  msg.style.animation = 'none';
  const b = bubbleOf(msg);
  if (b) b.style.visibility = 'hidden';
  flight.msg = msg;
}

/** Лента: новый свой пузырь `msg` — если его только что отправили отсюда, он вылетает из поля ввода. */
export function flyFromComposer(msg: HTMLElement): void {
  const from = origin;
  if (!from || performance.now() - from.at > 2500 || reducedMotion()) return;
  origin = null;
  const bubble = bubbleOf(msg);
  if (!bubble) return;
  // своя анимация появления сообщения здесь лишняя
  msg.style.animation = 'none';
  bubble.style.visibility = 'hidden';
  const current = { msg };
  flight = current;
  // ждём кадр: лента успевает докрутиться вниз, и место пузыря уже окончательное
  requestAnimationFrame(() => {
    const target = current.msg;
    const to = target.getBoundingClientRect();
    const b = (bubbleOf(target) ?? bubble).getBoundingClientRect();
    const ghost = target.cloneNode(true) as HTMLElement;
    ghost.classList.add('send-fly');
    ghost.classList.remove('msg--enter');
    ghost.style.position = 'fixed';
    ghost.style.left = `${to.left}px`;
    ghost.style.top = `${to.top}px`;
    ghost.style.width = `${to.width}px`;
    ghost.querySelector<HTMLElement>('.bubble')?.style.removeProperty('visibility');
    document.body.appendChild(ghost);
    // пузырь начинается там, где был текст в поле ввода, и чуть меньше
    const dx = from.left - b.left;
    const dy = from.bottom - b.bottom;
    // у каждого отрезка своя кривая: общая сжала бы весь полёт в первые кадры
    const o = `${b.left - to.left}px 100%`;
    const fly = ghost.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(0.9)`, opacity: 0.5, transformOrigin: o, easing: 'cubic-bezier(0.3, 0.7, 0.3, 1)' },
        { transform: 'translate(0, -4px) scale(1.02)', opacity: 1, offset: 0.78, transformOrigin: o, easing: 'ease-out' },
        { transform: 'none', opacity: 1, transformOrigin: o },
      ],
      { duration: 420, easing: 'linear' },
    );
    const done = () => {
      // показать тот пузырь, что сейчас в ленте (мог смениться за время полёта)
      const landed = current.msg;
      bubbleOf(landed)?.style.removeProperty('visibility');
      if (flight === current) flight = null;
      // копия снимается кадром позже: настоящий пузырь успевает отрисоваться — без мигания
      requestAnimationFrame(() => ghost.remove());
    };
    fly.finished.then(done, done);
  });
}
