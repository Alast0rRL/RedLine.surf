// Переключатель с красной «каплей» — перенос dropRenderer из Redline Чата (apps/chat/src/components/ChatSwitch.tsx)
// без React и для любого числа вкладок. В чате каплю двигает лента ListPager; здесь — своя пружина
// с жёсткостью как в чате (apps/chat/src/lib/motion.ts), но с бо́льшим затуханием — без «отскока».
//
// Разметка: контейнер с кнопками-вкладками (класс rl-goo__tab, активная — aria-selected="true" или .is-active).
//   const sw = gooSwitch(nav);      // nav — элемент со вкладками; слои капли добавляются сами
//   sw.go(index)                    // перевести каплю (обычно не нужно: следит за aria-selected/.is-active)
// Стили — goo-switch.css (входят в index.css).

const SPRING = { stiffness: 210, dampingRatio: 0.9 };
const DAMP = 2 * SPRING.dampingRatio * Math.sqrt(SPRING.stiffness);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function gooSwitch(track) {
  if (!track || track.__rlGoo) return track && track.__rlGoo;
  track.classList.add('rl-goo');
  const tabs = [...track.querySelectorAll('.rl-goo__tab')];
  // Капля — одна «таблетка», которая тянется между вкладками. Без SVG-фильтра «слипания» (размытие на каждом
  // кадре) и без хвостовых капель: анимация идёт ровно.
  const pre = document.createElement('div');
  pre.innerHTML =
    '<span class="rl-goo__glow" aria-hidden="true"></span>' +
    '<span class="rl-goo__goo" aria-hidden="true">' +
    '<span class="rl-goo__blob rl-goo__pill"></span></span>';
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

  const pill = track.querySelector('.rl-goo__pill');
  const glow = track.querySelector('.rl-goo__glow');
  let geo = { xs: [], ws: [], h: 0, top: 0, tw: 0 };
  const measure = () => {
    geo = {
      xs: tabs.map((t) => t.offsetLeft),
      ws: tabs.map((t) => t.offsetWidth),
      h: pill.offsetHeight || 34,
      top: pill.parentElement.offsetTop || 3,
      tw: track.clientWidth,
    };
  };
  // p — дробный номер вкладки; между вкладками a и a+1 рисуем так же, как чат между «Чаты» и «Telegram»
  const draw = (p, v) => {
    const { xs, ws, h, top, tw } = geo;
    if (!ws.length || !ws[0]) return false;
    const n = tabs.length;
    const a = clamp(Math.floor(p), 0, Math.max(0, n - 2));
    const b = Math.min(n - 1, a + 1);
    const q = clamp(p - a, 0, 1);
    const ax = xs[a], aw = ws[a], bx = xs[b], bw = ws[b];
    const ac = ax + aw / 2;
    const dist = bx + bw / 2 - ac;
    // растяжение и сплющивание — только от скорости: через среднюю вкладку капля не «пульсирует»
    const speed = Math.min(1, Math.abs(v) / 7);
    const stretch = 36 * speed;
    let w = aw + (bw - aw) * q + stretch;
    const center = ac + dist * q;
    const sy = 1 - 0.12 * speed;
    w = Math.max(w, h);
    const left = center - w / 2;
    const ys = sy.toFixed(4);
    pill.style.width = `${w.toFixed(2)}px`;
    pill.style.transform = `translate3d(${left.toFixed(2)}px,0,0) scaleY(${ys})`;
    const inset = top + ((1 - sy) * h) / 2;
    lit.style.clipPath = `inset(${inset.toFixed(2)}px ${(tw - left - w).toFixed(2)}px ${inset.toFixed(2)}px ${left.toFixed(2)}px round 999px)`;
    glow.style.transform = `translate3d(${(center - 40).toFixed(2)}px,0,0) scaleX(${(1 + stretch / 80).toFixed(3)})`;
    glow.style.opacity = (0.15 + 0.5 * speed).toFixed(3);
    return false;
  };

  const activeIndex = () => {
    const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.classList.contains('is-active'));
    return i < 0 ? 0 : i;
  };
  let p = activeIndex(), vel = 0, target = p, raf = 0, last = 0;
  const step = (ts) => {
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 1 / 60;
    last = ts;
    // мелкие шаги пружины: при пропущенном кадре капля не прыгает
    const n = Math.max(1, Math.ceil(dt / (1 / 240)));
    for (let i = 0; i < n; i++) {
      const h = dt / n;
      vel += (-SPRING.stiffness * (p - target) - DAMP * vel) * h;
      p += vel * h;
    }
    const settled = Math.abs(p - target) < 0.002 && Math.abs(vel) < 0.01;
    if (settled) { p = target; vel = 0; }
    const busy = draw(p, vel);
    raf = settled && !busy ? 0 : requestAnimationFrame(step);
    if (!raf) last = 0;
  };
  const go = (i) => {
    target = clamp(i, 0, tabs.length - 1);
    if (reduced()) { p = target; vel = 0; draw(p, 0); return; }
    if (!raf) raf = requestAnimationFrame(step);
  };
  const snap = () => { measure(); draw(p, 0); };
  snap();
  new ResizeObserver(snap).observe(track);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(snap);
  new MutationObserver(() => { const i = activeIndex(); if (i !== target) go(i); })
    .observe(track, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'class'] });
  const api = { go, measure: snap };
  track.__rlGoo = api;
  return api;
}
