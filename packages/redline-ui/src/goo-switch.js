// Переключатель с красной «каплей» — перенос dropRenderer из Redline Чата (apps/chat/src/components/ChatSwitch.tsx)
// без React и для любого числа вкладок. В чате каплю двигает лента ListPager; здесь — своя пружина
// с теми же константами (apps/chat/src/lib/motion.ts: SPRING = { stiffness: 210, dampingRatio: 0.78 }).
//
// Разметка: контейнер с кнопками-вкладками (класс rl-goo__tab, активная — aria-selected="true" или .is-active).
//   const sw = gooSwitch(nav);      // nav — элемент со вкладками; слои капли добавляются сами
//   sw.go(index)                    // перевести каплю (обычно не нужно: следит за aria-selected/.is-active)
// Стили — goo-switch.css (входят в index.css).

const SPRING = { stiffness: 210, dampingRatio: 0.78 };
const DAMP = 2 * SPRING.dampingRatio * Math.sqrt(SPRING.stiffness);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let uid = 0;

export function gooSwitch(track) {
  if (!track || track.__rlGoo) return track && track.__rlGoo;
  track.classList.add('rl-goo');
  const tabs = [...track.querySelectorAll('.rl-goo__tab')];
  const id = `rl-goo-f${++uid}`;
  const pre = document.createElement('div');
  pre.innerHTML =
    `<svg class="rl-goo__defs" aria-hidden="true" focusable="false"><filter id="${id}">` +
    '<feGaussianBlur in="SourceGraphic" stdDeviation="5" result="blur" />' +
    '<feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -8" result="goo" />' +
    '<feComposite in="SourceGraphic" in2="goo" operator="atop" /></filter></svg>' +
    '<span class="rl-goo__glow" aria-hidden="true"></span>' +
    `<span class="rl-goo__goo" aria-hidden="true" style="filter:url(#${id})">` +
    '<span class="rl-goo__blob rl-goo__blob--l"></span><span class="rl-goo__blob rl-goo__blob--m"></span>' +
    '<span class="rl-goo__blob rl-goo__blob--r"></span>' +
    '<span class="rl-goo__blob rl-goo__blob--drop"></span><span class="rl-goo__blob rl-goo__blob--drop"></span></span>';
  track.prepend(...pre.childNodes);
  const lit = document.createElement('span');
  lit.className = 'rl-goo__lit';
  lit.setAttribute('aria-hidden', 'true');
  for (const t of tabs) {
    const s = document.createElement('span');
    s.textContent = t.textContent.trim();
    lit.append(s);
  }
  track.append(lit);

  const [capL, mid, capR] = ['l', 'm', 'r'].map((k) => track.querySelector(`.rl-goo__blob--${k}`));
  const drops = [...track.querySelectorAll('.rl-goo__blob--drop')];
  const glow = track.querySelector('.rl-goo__glow');
  let geo = { xs: [], ws: [], h: 0, top: 0, tw: 0 };
  const measure = () => {
    geo = {
      xs: tabs.map((t) => t.offsetLeft),
      ws: tabs.map((t) => t.offsetWidth),
      h: capL.offsetHeight || 34,
      top: capL.parentElement.offsetTop || 3,
      tw: track.clientWidth,
    };
  };
  const state = drops.map((d, i) => {
    const k = SPRING.stiffness * (i ? 0.75 : 1.2);
    return { x: NaN, v: 0, k, c: 2 * Math.sqrt(k), size: d.offsetWidth || 14 };
  });

  // p — дробный номер вкладки; между вкладками a и a+1 рисуем так же, как чат между «Чаты» и «Telegram»
  const draw = (p, v, dt) => {
    const { xs, ws, h, top, tw } = geo;
    if (!ws.length || !ws[0]) return false;
    const n = tabs.length;
    const a = clamp(Math.floor(p), 0, Math.max(0, n - 2));
    const b = Math.min(n - 1, a + 1);
    const q = clamp(p - a, 0, 1);
    const ax = xs[a], aw = ws[a], bx = xs[b], bw = ws[b];
    const ac = ax + aw / 2;
    const dist = bx + bw / 2 - ac;
    const bell = Math.sin(Math.PI * q);
    const speed = Math.min(1, Math.abs(v) / 3.5);
    const stretch = Math.abs(dist) * bell * (0.18 + 0.08 * speed);
    let w = aw + (bw - aw) * q + stretch;
    const center = ac + dist * q;
    const sy = 1 - 0.1 * bell - 0.04 * speed;
    w = Math.max(w, h);
    const left = center - w / 2;
    const ys = sy.toFixed(4);
    capL.style.transform = `translate3d(${left.toFixed(2)}px,0,0) scaleY(${ys})`;
    capR.style.transform = `translate3d(${(left + w - h).toFixed(2)}px,0,0) scaleY(${ys})`;
    mid.style.transform = `translate3d(${(left + h / 2).toFixed(2)}px,0,0) scale(${((w - h) / 100).toFixed(4)},${ys})`;
    const inset = top + ((1 - sy) * h) / 2;
    lit.style.clipPath = `inset(${inset.toFixed(2)}px ${(tw - left - w).toFixed(2)}px ${inset.toFixed(2)}px ${left.toFixed(2)}px round 999px)`;
    glow.style.transform = `translate3d(${(center - 40).toFixed(2)}px,0,0) scaleX(${(1 + stretch / 80).toFixed(3)})`;
    glow.style.opacity = (0.15 + 0.5 * Math.max(speed, bell * 0.6)).toFixed(3);
    let busy = false;
    state.forEach((s, i) => {
      if (Number.isNaN(s.x) || dt <= 0) { s.x = center; s.v = 0; }
      else {
        const acc = -s.k * (s.x - center) - s.c * s.v;
        s.v += acc * dt;
        s.x += s.v * dt;
      }
      const gap = Math.abs(s.x - center);
      if (gap > 1 || Math.abs(s.v) > 15) busy = true;
      else { s.x = center; s.v = 0; }
      const sc = clamp(gap / (w * 0.3), 0, 1) * (1 - i * 0.18);
      drops[i].style.transform = `translate3d(${(s.x - s.size / 2).toFixed(2)}px,0,0) scale(${sc.toFixed(3)})`;
      drops[i].style.opacity = clamp(sc * 4, 0, 1).toFixed(3);
    });
    return busy;
  };

  const activeIndex = () => {
    const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.classList.contains('is-active'));
    return i < 0 ? 0 : i;
  };
  let p = activeIndex(), vel = 0, target = p, raf = 0, last = 0;
  const step = (ts) => {
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 1 / 60;
    last = ts;
    const acc = -SPRING.stiffness * (p - target) - DAMP * vel;
    vel += acc * dt;
    p += vel * dt;
    const settled = Math.abs(p - target) < 0.002 && Math.abs(vel) < 0.01;
    if (settled) { p = target; vel = 0; }
    const busy = draw(p, vel, dt);
    raf = settled && !busy ? 0 : requestAnimationFrame(step);
    if (!raf) last = 0;
  };
  const go = (i) => {
    target = clamp(i, 0, tabs.length - 1);
    if (reduced()) { p = target; vel = 0; draw(p, 0, 0); return; }
    if (!raf) raf = requestAnimationFrame(step);
  };
  const snap = () => { measure(); draw(p, 0, 0); };
  snap();
  new ResizeObserver(snap).observe(track);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(snap);
  new MutationObserver(() => { const i = activeIndex(); if (i !== target) go(i); })
    .observe(track, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'class'] });
  const api = { go, measure: snap };
  track.__rlGoo = api;
  return api;
}
