/**
 * Волны внизу экрана — общие для всех сайтов Redline (стили — waves.css).
 *
 *   <rl-waves></rl-waves>              — волны внизу родителя
 *   <rl-waves fixed></rl-waves>        — к низу окна, под содержимым страницы
 *   <rl-waves subtle></rl-waves>       — низкие (48 px)
 *
 * В React (чат) та же разметка рисуется компонентом: wavesMarkup() даёт её строкой,
 * WAVE_PATH и WAVE_LAYERS — для JSX.
 */

export const WAVE_PATH = 'M-160 44c30 0 58-18 88-18s 58 18 88 18 58-18 88-18 58 18 88 18 v44h-352z';
/** Сдвиг слоёв по высоте в единицах viewBox (из 28). */
export const WAVE_LAYERS = [0, 3, 5, 7];

const SVG_NS = 'http://www.w3.org/2000/svg';

/** top слоя в процентах — как в чате. */
export function waveLayerTop(y) {
  return `${((y / 28) * 100).toFixed(3)}%`;
}

/** Разметка слоёв строкой (для первого кадра страницы до запуска JS). */
export function wavesMarkup() {
  return WAVE_LAYERS.map((y, i) =>
    `<svg class="wave-layer wave-layer--${i + 1}" style="top: ${waveLayerTop(y)}" xmlns="${SVG_NS}" viewBox="-160 24 352 28" preserveAspectRatio="none"><path d="${WAVE_PATH}"/></svg>`,
  ).join('');
}

/**
 * Все волны на странице — на общих часах: анимация как будто идёт с загрузки страницы. Иначе новая
 * волна (заставка → страница) начиналась в другой фазе и одна волна «перескакивала» в другую.
 */
export function syncWaves(root) {
  root.querySelectorAll('.wave-layer').forEach((el) => {
    if (!el.getAnimations) return;
    for (const a of el.getAnimations()) a.startTime = 0;
  });
}

/** Создаёт элемент волн (div.waves) — для страниц без custom elements или внутри других компонентов. */
export function createWaves({ fixed = false, subtle = false, className = '' } = {}) {
  const el = document.createElement('div');
  el.className = ['waves', fixed && 'waves--fixed', subtle && 'waves--subtle', className].filter(Boolean).join(' ');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = wavesMarkup();
  requestAnimationFrame(() => syncWaves(el));
  return el;
}

class RlWaves extends HTMLElement {
  connectedCallback() {
    if (this.childElementCount) return;
    this.classList.add('waves');
    if (this.hasAttribute('fixed')) this.classList.add('waves--fixed');
    if (this.hasAttribute('subtle')) this.classList.add('waves--subtle');
    this.setAttribute('aria-hidden', 'true');
    this.innerHTML = wavesMarkup();
    requestAnimationFrame(() => syncWaves(this));
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('rl-waves')) {
  customElements.define('rl-waves', RlWaves);
}
