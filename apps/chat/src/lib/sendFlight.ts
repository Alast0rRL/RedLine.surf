/**
 * Отправка: пузырь своего сообщения вылетает из поля ввода и встаёт на место в ленте
 * (как в iMessage/Telegram). Поле ввода запоминает, откуда полетит текст, лента —
 * когда появится новый свой пузырь — пускает его копию из этой точки, а настоящий
 * показывает, когда копия долетит.
 */

type Origin = { left: number; bottom: number; at: number };
let origin: Origin | null = null;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Поле ввода: запомнить, откуда вылетит отправленный текст. */
export function markSendOrigin(input: HTMLElement): void {
  const r = input.getBoundingClientRect();
  origin = { left: r.left, bottom: r.bottom, at: performance.now() };
}

/** Лента: новый свой пузырь `msg` — если его только что отправили отсюда, он вылетает из поля ввода. */
export function flyFromComposer(msg: HTMLElement): void {
  const from = origin;
  if (!from || performance.now() - from.at > 2500 || reducedMotion()) return;
  origin = null;
  const bubble = msg.querySelector<HTMLElement>('.bubble');
  if (!bubble) return;
  // своя анимация появления сообщения здесь лишняя
  msg.style.animation = 'none';
  bubble.style.visibility = 'hidden';
  // ждём кадр: лента успевает докрутиться вниз, и место пузыря уже окончательное
  requestAnimationFrame(() => {
    const to = msg.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const ghost = msg.cloneNode(true) as HTMLElement;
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
      bubble.style.removeProperty('visibility');
      ghost.remove();
    };
    fly.finished.then(done, done);
  });
}
