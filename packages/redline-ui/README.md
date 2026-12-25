# @redline/ui — общая библиотека стилей Redline

Одна дизайн-система для всех сайтов Redline (Home, Чат, сайт Minecraft, RedHead). Новые сайты подключают её, а не заводят свои цвета и кнопки.

## Подключение

Обычная страница без сборки (так сделано в Redline Home: сервер отдаёт `src/` по адресу `/ui/`):

```html
<link rel="stylesheet" href="/ui/index.css">
<script type="module" src="/ui/index.js"></script>
```

Через пакет (pnpm workspace): `import '@redline/ui/index.css'`, `import { gooSwitch } from '@redline/ui'`.

## Что внутри

| Файл | Что |
|---|---|
| `tokens.css` | Токены: цвета (`--rl-red-500`, `--rl-red-500-rgb`, `--rl-color-*`), шрифты, отступы, радиусы. Светлая тема — по умолчанию, тёмная — `[data-theme="dark"]` |
| `base.css` | Сброс и базовая типографика |
| `components.css` | Карточки `.rl-card`, кнопки `.rl-btn` (`--primary`, `--ghost`, `--sm`, `--block`), шапка `.rl-nav`, поля `.rl-input` |
| `red-lines.css`, `red-lines.js` | Фирменные красные линии на фоне (`<rl-red-lines>`) |
| `goo-switch.css`, `goo-switch.js` | Переключатель вкладок с красной «каплей» — тот же, что «Чаты / Telegram» в Redline Чате |
| `theme.js` | Переключение светлой и тёмной темы (`data-rl-theme-toggle`) |
| `modal.js`, `toast.js`, `avatar.js` | Модальное окно, всплывашки, цвет аватара по имени |

## Переключатель с каплей (`gooSwitch`)

Перенесён из Redline Чата (`apps/chat/src/components/ChatSwitch.tsx` + `.chat-switch` в `styles/app.css`): та же капля из двух кругов и растянутой середины, «мостик» на полпути, капельки на пружинках, SVG-фильтр «goo», белые буквы, обрезанные по капле. Пружина — с теми же константами, что в чате (`SPRING` в `apps/chat/src/lib/motion.ts`). Работает для любого числа вкладок и без React.

```html
<nav class="home-tabs" role="tablist">
  <button class="rl-goo__tab" role="tab" aria-selected="true">Главная</button>
  <button class="rl-goo__tab" role="tab" aria-selected="false">Умный дом</button>
  <button class="rl-goo__tab" role="tab" aria-selected="false">Мониторинг</button>
</nav>
<script type="module">
  import { gooSwitch } from '/ui/goo-switch.js';
  gooSwitch(document.querySelector('.home-tabs'));
</script>
```

Капля сама следит за `aria-selected="true"` или классом `.is-active` у вкладок: страница переключает вкладки как обычно, капля перетекает следом. Вручную — `sw.go(индекс)`. При `prefers-reduced-motion` капля переходит сразу, без анимации.

## Правила

- Цвета, отступы и радиусы берутся только из токенов, своих «красных» на сайтах не заводить.
- Новый общий элемент — сюда (CSS и, если нужно, JS) и строку в таблицу выше, затем подключить на сайтах.
- Чат пока держит свою копию переключателя в React (ему нужна связка с лентой ListPager). Меняешь каплю — поменяй в обоих местах.
