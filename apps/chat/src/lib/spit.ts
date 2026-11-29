/**
 * Волна внизу «выплёвывает» отправленное сообщение: с гребня над полем ввода вспучивается
 * красная капля, отрывается (SVG-фильтр «goo» тянет перемычку) и летит туда, где появится пузырь.
 * Сама волна при этом чуть приседает и пружинит обратно.
 */

const FILTER_ID = 'rl-spit-goo';

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function ensureFilter(): void {
  if (document.getElementById(FILTER_ID)) return;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.position = 'absolute';
  svg.innerHTML = `<filter id="${FILTER_ID}"><feGaussianBlur in="SourceGraphic" stdDeviation="6" result="b"/><feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9" result="g"/><feComposite in="SourceGraphic" in2="g" operator="atop"/></filter>`;
  document.body.appendChild(svg);
}

/** Запустить «плевок» от поля ввода `box` к ленте. */
export function spit(box: HTMLElement): void {
  if (reducedMotion()) return;
  const pane = box.closest('.pane--room');
  const inner = pane?.querySelector<HTMLElement>('.timeline__inner');
  const send = box.querySelector<HTMLElement>('.composer .rl-btn--primary') ?? box;
  if (!inner) return;
  ensureFilter();

  const b = box.getBoundingClientRect();
  const s = send.getBoundingClientRect();
  const t = inner.getBoundingClientRect();
  // гребень волны над полем ввода, под кнопкой «Отправить»
  const fromX = s.left + s.width / 2;
  const fromY = b.top + 6;
  // туда, где у правого края ленты встанет новый пузырь
  const toX = Math.min(t.right, window.innerWidth) - 56;
  const toY = b.top - 46;

  const layer = document.createElement('div');
  layer.className = 'spit';
  layer.style.filter = `url(#${FILTER_ID})`;
  const mound = document.createElement('span');
  mound.className = 'spit__mound';
  const drop = document.createElement('span');
  drop.className = 'spit__drop';
  const tail = document.createElement('span');
  tail.className = 'spit__drop spit__drop--tail';
  layer.append(mound, drop, tail);
  document.body.appendChild(layer);

  const at = (x: number, y: number, size: number) => `translate(${x - size / 2}px, ${y - size / 2}px)`;
  const ease = 'cubic-bezier(0.3, 0, 0.2, 1)';

  // бугор на гребне: вспучивается и опадает
  mound.animate(
    [
      { transform: `${at(fromX, fromY + 10, 44)} scale(0.6, 0.2)`, opacity: 0 },
      { transform: `${at(fromX, fromY, 44)} scale(1, 0.7)`, opacity: 1, offset: 0.3 },
      { transform: `${at(fromX, fromY + 8, 44)} scale(0.5, 0.25)`, opacity: 1, offset: 0.65 },
      { transform: `${at(fromX, fromY + 14, 44)} scale(0.2, 0.1)`, opacity: 0 },
    ],
    { duration: 480, easing: ease, fill: 'both' },
  );
  // капля: отрывается от бугра и по дуге летит к месту пузыря, растекаясь в него
  const midX = fromX + (toX - fromX) * 0.45;
  const midY = Math.min(fromY, toY) - 26;
  const flight = drop.animate(
    [
      { transform: `${at(fromX, fromY + 4, 22)} scale(0.4)`, opacity: 0 },
      { transform: `${at(fromX, fromY - 6, 22)} scale(1, 1.25)`, opacity: 1, offset: 0.25 },
      { transform: `${at(midX, midY, 22)} scale(1.05, 0.95)`, opacity: 1, offset: 0.6 },
      { transform: `${at(toX, toY, 22)} scale(2.2, 1.6)`, opacity: 0 },
    ],
    { duration: 520, easing: ease, fill: 'both' },
  );
  // капелька-хвост: срывается следом и тонет обратно в волне
  tail.animate(
    [
      { transform: `${at(fromX, fromY + 4, 10)} scale(0.3)`, opacity: 0 },
      { transform: `${at(fromX + (midX - fromX) * 0.3, fromY - 22, 10)} scale(1)`, opacity: 1, offset: 0.45 },
      { transform: `${at(fromX + (midX - fromX) * 0.35, fromY + 10, 10)} scale(0.3)`, opacity: 0 },
    ],
    { duration: 520, delay: 70, easing: ease, fill: 'both' },
  );
  // волна приседает от отдачи и пружинит
  document.querySelector<HTMLElement>('.app > .app__waves')?.animate(
    [
      { transform: 'none' },
      { transform: 'translateY(5px) scaleY(0.94)', offset: 0.3 },
      { transform: 'translateY(-3px) scaleY(1.03)', offset: 0.65 },
      { transform: 'none' },
    ],
    { duration: 560, easing: 'ease-in-out' },
  );
  flight.finished.catch(() => {}).finally(() => setTimeout(() => layer.remove(), 120));
}
