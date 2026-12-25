/**
 * Заставка загрузки — общая для всех сайтов Redline (стили — splash.css, волны — waves.js).
 * Перенесена из чата (apps/chat/src/screens/Splash.tsx) без изменений в рисунке:
 * две точки вытягиваются в кольцо из двух красных дуг; когда страница готова — кольцо
 * выстреливает линию по диагонали, и экран раскрывается занавесом по этой линии.
 * «Меньше движения» — кольцо пульсирует, выход — плавное исчезновение.
 *
 *   import { showSplash } from '/ui/splash.js';
 *   const splash = showSplash({ text: 'Загружаем…' });
 *   splash.ready();            // страница готова — проиграть выход и убрать заставку
 *   splash.fail('Нет связи');  // показать ошибку вместо кольца (выход не запускается)
 *   await splash.done;         // заставка ушла
 */
import { createWaves } from './waves.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_R = 22;
const SPIN_DEG_PER_MS = 0.36; // один оборот ~1 с
const INTRO_MS = 1100;
const EXIT_MS = 1000;
// линии встречаются в центре через ~0,15 с после того, как хвосты вошли в линию
const MEET_MS = 150 / 0.36 + 150;
const CURTAIN_MS = 1000;
const CORNER_PAD = 24; // запас за угол экрана, чтобы свечение края тоже ушло

const clamp01 = (t) => Math.min(1, Math.max(0, t));
const smooth = (x) => { const q = clamp01(x); return q * q * (3 - 2 * q); };
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

function el(tag, className, attrs) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}
function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

/** 7 точек дуги окружности (две кубические кривые) от угла from до to, градусы. */
function arcPts(c, r, from, to) {
  const out = [];
  const mid = (from + to) / 2;
  for (const [a0, a1] of [[from, mid], [mid, to]]) {
    const a = (a0 * Math.PI) / 180;
    const b = (a1 * Math.PI) / 180;
    const k = (4 / 3) * Math.tan((b - a) / 4);
    const p0 = [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
    const p3 = [c[0] + r * Math.cos(b), c[1] + r * Math.sin(b)];
    const p1 = [p0[0] - k * r * Math.sin(a), p0[1] + k * r * Math.cos(a)];
    const p2 = [p3[0] + k * r * Math.sin(b), p3[1] - k * r * Math.cos(b)];
    if (!out.length) out.push(p0);
    out.push(p1, p2, p3);
  }
  return out;
}
const toD = (p) =>
  `M${p[0][0]},${p[0][1]} C${p[1][0]},${p[1][1]} ${p[2][0]},${p[2][1]} ${p[3][0]},${p[3][1]} ` +
  `C${p[4][0]},${p[4][1]} ${p[5][0]},${p[5][1]} ${p[6][0]},${p[6][1]}`;

/** Кольцо из двух дуг для «меньше движения». */
function splashRing() {
  const c = 2 * Math.PI * RING_R;
  const arc = c * (150 / 360);
  const svg = svgEl('svg', { class: 'splash-ring splash-ring--spin', viewBox: '0 0 50 50', width: '52', height: '52', 'aria-hidden': 'true', focusable: 'false' });
  const g = svgEl('g', { class: 'splash-ring__rotor' });
  for (const rot of [null, 'rotate(180 25 25)']) {
    const circle = svgEl('circle', { class: 'splash-ring__arc', cx: '25', cy: '25', r: String(RING_R) });
    circle.style.strokeDasharray = `${arc} ${c - arc}`;
    if (rot) circle.setAttribute('transform', rot);
    g.append(circle);
  }
  svg.append(g);
  return svg;
}

/**
 * Кольцо загрузки из двух красных дуг (intro → spin → exit), рисуется в SVG во весь экран.
 * Возвращает { setMode(mode), destroy() }.
 */
function morphLines(overlay, center, { onIntroDone, onExitDone }) {
  const svg = svgEl('svg', { class: 'splash-morph splash-morph--top', 'aria-hidden': 'true', focusable: 'false' });
  const pathA = svgEl('path', { class: 'rl-saber' });
  const pathB = svgEl('path', { class: 'rl-saber' });
  const pathL = svgEl('path', { class: 'rl-saber' });
  svg.append(pathA, pathB, pathL);
  // длинная линия выхода — тонкий div (как края занавеса): SVG во весь экран телефон не успевал перерисовать
  const exitEl = el('div', 'splash-edge splash-edge--exit', { 'aria-hidden': 'true' });
  exitEl.style.opacity = '0';
  overlay.append(svg, exitEl);

  let mode = 'intro';
  let start = performance.now();
  let angle = 0;
  let doneMode = null;
  let launch = null;
  let spinAnim = null;
  let raf = 0;
  let last = performance.now();

  const frame = (now) => {
    const dt = Math.min(64, Math.max(0, now - last));
    last = now;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const c = [center.x, center.y];
    const m = mode;
    const t = Math.max(0, now - start);
    if (m !== 'spin' && spinAnim) {
      const ms = Number(spinAnim.currentTime ?? 0);
      angle += (ms * SPIN_DEG_PER_MS) % 360;
      spinAnim.cancel();
      spinAnim = null;
    }
    const u = [Math.SQRT1_2, -Math.SQRT1_2]; // диагональ снизу-слева → вверх-вправо
    const TAIL = 150; // градусов у каждой дуги в кольце
    let tail = TAIL;
    let lineO = 1;
    let width = 3;
    let shots = 0;
    if (m === 'intro') {
      const x = clamp01(t / INTRO_MS);
      // две точки плавно появляются и начинают вращаться; след — ровно пройденный путь (как у кометы)
      lineO = smooth(x / 0.25);
      angle += dt * SPIN_DEG_PER_MS * smooth((x - 0.2) / 0.45);
      if (t >= INTRO_MS && doneMode !== 'intro') {
        doneMode = 'intro';
        onIntroDone();
      }
    } else if (m === 'spin') {
      // кольцо стоит, крутит его слой анимацией браузера — она идёт и когда JS занят
      if (!spinAnim && svg.animate) {
        svg.style.transformOrigin = `${c[0]}px ${c[1]}px`;
        spinAnim = svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
          duration: 360 / SPIN_DEG_PER_MS,
          iterations: Infinity,
        });
      } else if (spinAnim) {
        raf = requestAnimationFrame(frame);
        return;
      }
    } else {
      // страница готова: кольцо крутится, пока головы дуг не встанут на диагональ, и каждая голова
      // выстреливает линию внутрь; хвосты втягиваются в линию, дальше — занавес
      if (!launch || launch.at === null) angle += dt * SPIN_DEG_PER_MS;
      const now0 = angle;
      if (launch === null) {
        const wait = (((15 - now0) % 180) + 180) % 180;
        launch = { ang: now0 + wait, at: null };
      }
      if (launch.at === null && now0 >= launch.ang) {
        launch.at = now;
        angle = launch.ang;
      }
      const since = launch.at === null ? -1 : now - launch.at;
      const x = since < 0 ? 0 : clamp01(since / EXIT_MS);
      shots = since < 0 ? 0 : x;
      if (since >= 0) tail = Math.max(0, TAIL - since * SPIN_DEG_PER_MS);
      if (since >= EXIT_MS && doneMode !== 'exit') {
        doneMode = 'exit';
        onExitDone();
      }
    }
    const ang = angle;
    if (m !== 'exit') {
      tail = Math.min(TAIL, ang);
      width = 3 + 2 * (1 - smooth(ang / 40));
    }
    const a = arcPts(c, RING_R, 300 + ang - tail, 300 + ang);
    const b = arcPts(c, RING_R, 120 + ang, 120 + ang - tail);
    for (const [p, pts] of [[pathA, a], [pathB, b]]) {
      p.setAttribute('d', toD(pts));
      p.style.opacity = String(tail < 0.5 ? 0 : lineO);
      p.style.strokeWidth = String(width);
    }
    if (shots > 0) {
      const ms = shots * EXIT_MS;
      const far = Math.hypot(w, h) * 1.3;
      const len = ms < MEET_MS
        ? RING_R * smooth(ms / MEET_MS)
        : RING_R + far * smooth((ms - MEET_MS) / (EXIT_MS - MEET_MS - 30)) ** 1.4;
      const seg = (sg) => {
        const p0 = [c[0] + sg * u[0] * RING_R, c[1] + sg * u[1] * RING_R];
        const p1 = [c[0] + sg * u[0] * (RING_R - len), c[1] + sg * u[1] * (RING_R - len)];
        return `M${p0[0]},${p0[1]} L${p1[0]},${p1[1]}`;
      };
      if (len <= RING_R) {
        pathL.setAttribute('d', `${seg(1)} ${seg(-1)}`);
        pathL.style.opacity = '1';
        exitEl.style.opacity = '0';
      } else {
        pathL.style.opacity = '0';
        const EL = 2 * Math.hypot(w, h) + 2 * CORNER_PAD;
        const half = Math.max(RING_R, len - RING_R);
        exitEl.style.left = `${c[0] - EL / 2}px`;
        exitEl.style.top = `${c[1] - 1.5}px`;
        exitEl.style.width = `${EL}px`;
        exitEl.style.transform = `rotate(-45deg) scaleX(${Math.min(1, (2 * half) / EL)})`;
        exitEl.style.opacity = '1';
      }
    } else {
      pathL.style.opacity = '0';
      exitEl.style.opacity = '0';
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);

  return {
    setMode(next) {
      if (next === mode) return;
      mode = next;
      start = performance.now();
    },
    destroy() {
      cancelAnimationFrame(raf);
      if (spinAnim) spinAnim.cancel();
      svg.remove();
      exitEl.remove();
    },
  };
}

/**
 * Занавес: экран режется по линии, в которую свернулось кольцо (45° через центр кольца),
 * половины с красными краями расходятся до углов экрана и уходят за них.
 */
function curtain(overlay, center, makeContent) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const c = center ? [center.x, center.y] : [w / 2, h / 2];
  const D = Math.hypot(w, h) * 2;
  const u = [Math.SQRT1_2, -Math.SQRT1_2];
  const n = [Math.SQRT1_2, Math.SQRT1_2];
  const p1 = [c[0] - u[0] * D, c[1] - u[1] * D];
  const p2 = [c[0] + u[0] * D, c[1] + u[1] * D];
  const poly = (sgn) => {
    const q = (p) => `${p[0] + sgn * n[0] * D}px ${p[1] + sgn * n[1] * D}px`;
    return `polygon(${p1[0]}px ${p1[1]}px, ${p2[0]}px ${p2[1]}px, ${q(p2)}, ${q(p1)})`;
  };
  const sides = [-1, 1].map((sgn) => {
    const side = el('div', `splash-curtain${sgn === 1 ? ' splash-curtain--b' : ''}`);
    if (sgn === 1) side.setAttribute('aria-hidden', 'true');
    const panel = el('div', 'splash-panel');
    panel.style.clipPath = poly(sgn);
    panel.append(makeContent());
    side.append(panel);
    return side;
  });
  // края — тонкие div, повёрнутые на -45°: дешёвый слой вместо SVG с фильтром на весь экран.
  // Пока занавес ждёт, края почти прозрачны, но на экране — телефон отрисует их заранее.
  const edgeLen = 2 * Math.hypot(w, h) + 2 * CORNER_PAD;
  const edges = [0, 1].map(() => {
    const e = el('div', 'splash-edge', { 'aria-hidden': 'true' });
    e.style.left = `${c[0] - edgeLen / 2}px`;
    e.style.top = `${c[1] - 1.5}px`;
    e.style.width = `${edgeLen}px`;
    e.style.opacity = '0.002';
    e.style.transform = 'rotate(-45deg)';
    return e;
  });
  overlay.append(...sides, ...edges);

  let raf = 0;
  return {
    run(onDone) {
      edges[0].style.opacity = '1';
      edges[1].style.opacity = '0';
      const start = performance.now();
      const move = (e, off) => { e.style.transform = `translate(${n[0] * off}px, ${n[1] * off}px) rotate(-45deg)`; };
      const frame = (now) => {
        const x = clamp01((now - start) / CURTAIN_MS);
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const dA = Math.min((0 - c[0]) * n[0] + (0 - c[1]) * n[1], -1) - CORNER_PAD;
        const dB = Math.max((vw - c[0]) * n[0] + (vh - c[1]) * n[1], 1) + CORNER_PAD;
        const e = easeInOut(x);
        const offA = dA * e;
        const offB = dB * e;
        sides[0].style.transform = `translate(${n[0] * offA}px, ${n[1] * offA}px)`;
        sides[1].style.transform = `translate(${n[0] * offB}px, ${n[1] * offB}px)`;
        move(edges[0], offA);
        move(edges[1], offB);
        // пока края лежат друг на друге, свечение складывалось — второй край проявляется по мере расхождения
        edges[1].style.opacity = String(Math.min(1, Math.abs(offB - offA) / 8));
        if (x >= 1) { onDone(); return; }
        raf = requestAnimationFrame(frame);
      };
      raf = requestAnimationFrame(frame);
    },
    destroy() { cancelAnimationFrame(raf); },
  };
}

/**
 * Показывает заставку поверх страницы. Возвращает { ready(), fail(message), setText(text), done }.
 * text — подпись под кольцом (можно не задавать).
 * fast — страница не ждёт заставку: если готова раньше, чем кольцо собралось, заставка просто
 *        быстро гаснет, без выхода линией и занавесом (нет минимального времени показа).
 */
export function showSplash({ text = '', parent = document.body, fast = false } = {}) {
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let phase = reduceMotion ? 'loading' : 'intro';
  let isReady = false;
  let error = null;
  let exitStarted = false;
  let finished = false;
  let fallback = 0;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  const overlay = el('div', 'splash-overlay');
  overlay.setAttribute('aria-busy', 'true');
  // экраны, появившиеся под заставкой, ждут её ухода (их волны почти прозрачны, см. splash.css)
  document.documentElement.setAttribute('data-splash', '');

  // содержимое панели: кольцо (якорь для замера центра) и подпись
  let textEls = [];
  function makeContent() {
    const content = el('div', 'splash__content');
    const status = el('div', 'splash__status', { 'aria-live': 'polite' });
    if (error) {
      const p = el('p', 'splash__error', { role: 'alert' });
      p.textContent = error;
      status.append(p);
    } else {
      const anchor = el('div', 'splash-ring-anchor');
      anchor.style.width = '52px';
      anchor.style.height = '52px';
      if (reduceMotion) anchor.append(splashRing());
      status.append(anchor);
      const p = el('p', 'splash__text');
      p.textContent = text;
      p.hidden = !text;
      textEls.push(p);
      status.append(p);
    }
    content.append(status);
    return content;
  }

  let fullPanel = el('div', 'splash-panel splash-panel--full');
  fullPanel.append(makeContent());
  overlay.append(fullPanel);
  // волны — одни на всю заставку, поверх панелей и занавеса
  overlay.append(createWaves({ className: 'splash-waves' }));
  parent.append(overlay);

  // центр кольца меряем один раз: на выходе содержимое перестраивается в другие панели
  const anchor = fullPanel.querySelector('.splash-ring-anchor');
  let center = null;
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    center = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  let morph = null;
  let curt = null;
  let cover = null;

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(fallback);
    if (morph) morph.destroy();
    if (curt) curt.destroy();
    overlay.remove();
    document.documentElement.removeAttribute('data-splash');
    resolveDone();
  }

  function startExit() {
    if (!isReady || error || exitStarted || finished) return;
    const quick = fast && phase === 'intro';
    if (phase === 'intro' && !quick) return; // сначала точки должны собраться в кольцо
    exitStarted = true;
    overlay.classList.add('splash-overlay--exiting');
    overlay.setAttribute('aria-busy', 'false');
    if (reduceMotion || quick) {
      if (morph) { morph.destroy(); morph = null; }
      // в «меньше движения» — просто плавное исчезновение (CSS)
      overlay.classList.add('splash-overlay--reduce', 'splash-overlay--shutter');
      fallback = setTimeout(finish, 260);
      return;
    }
    phase = 'exit-lines';
    // занавес монтируется заранее под целой панелью: на телефоне новые слои растрируются не сразу
    curt = curtain(overlay, center, makeContent);
    cover = fullPanel;
    cover.classList.add('splash-panel--cover');
    if (morph) morph.setMode('exit');
    fallback = setTimeout(finish, 4200);
  }

  if (!reduceMotion && center) {
    morph = morphLines(overlay, center, {
      onIntroDone() {
        if (phase === 'intro') phase = 'loading';
        if (morph && phase === 'loading') morph.setMode('spin');
        startExit();
      },
      onExitDone() {
        if (phase !== 'exit-lines') return;
        phase = 'exit-shutter';
        overlay.classList.add('splash-overlay--shutter');
        if (morph) { morph.destroy(); morph = null; }
        if (cover) { cover.remove(); cover = null; }
        if (curt) curt.run(finish);
      },
    });
  } else if (phase === 'intro') {
    phase = 'loading';
  }

  return {
    ready() {
      isReady = true;
      startExit();
    },
    fail(message) {
      error = String(message || 'Ошибка');
      if (morph) { morph.destroy(); morph = null; }
      fullPanel.replaceChildren(makeContent());
      overlay.setAttribute('aria-busy', 'false');
    },
    destroy() {
      finish();
    },
    setText(next) {
      text = String(next || '');
      for (const p of textEls) { p.textContent = text; p.hidden = !text; }
    },
    done,
  };
}
