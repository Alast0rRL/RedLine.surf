# Деплой Redline: сайт и чат

```
браузер / PWA ──https──▶ обратный прокси (Caddy, TLS)
                           ├─ minecraft.<домен> → 127.0.0.1:8000  site       сайт Minecraft-сервера
                           │  (корень <домен> и www — 301 на minecraft.)
                           ├─ chat.<домен>   → 127.0.0.1:8090  chat          nginx + статика клиента
                           └─ matrix.<домен> → 127.0.0.1:8008  continuwuity  homeserver
continuwuity ──http (внутренняя сеть 10.89.0.0/24)──▶ push:8080 ──Web Push──▶ FCM / Mozilla / Apple
```

| Сервис | Что это |
|---|---|
| `continuwuity` | Matrix homeserver (Rust, RocksDB). Регистрация только по приглашению, федерации нет. |
| `push` | свой push gateway (`apps/push-gateway`): Matrix Push API → Web Push (VAPID). |
| `chat` | клиент (`apps/chat`): nginx, строгий CSP, `config.json` собирается из `.env` при старте. |
| `site` | сайт Minecraft-сервера (`apps/site`, FastAPI). Адреса — `SITE_URL`, `MC_SERVER_ADDRESS`, `MAP_URL` в `.env`. |

## Первый запуск

```bash
cd deploy
cp .env.example .env
pnpm --filter @redline/push-gateway vapid   # → VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY в .env
# openssl rand -hex 24 → FAMILY_REGISTRATION_TOKEN и MC_REGISTRATION_TOKEN
# заполнить SERVER_NAME, HOMESERVER_URL, CONTINUWUITY_VERSION, BOT_USERS
docker compose build
```

`SERVER_NAME` — часть всех Matrix ID (`@mama:redline.surf`); после первого запуска его не поменять.

### Первый администратор

Приглашать ещё некому, поэтому первый аккаунт создаётся командой при старте (`--execute`).
Первый пользователь становится администратором сам. `users make-user-admin` следом не добавлять:
команда падает и останавливает сервер.

```bash
umask 077; openssl rand -base64 24 | tr -d '/+=' > ~/redline-admin-password
# у образа нет ENTRYPOINT — бинарник указываем явно
docker compose run -d --name rl-bootstrap continuwuity /sbin/conduwuit --execute "users create admin $(cat ~/redline-admin-password)"
sleep 20; docker stop rl-bootstrap; docker rm rl-bootstrap
docker compose up -d
```

Сервер печатает этот пароль в лог `rl-bootstrap`, поэтому считать его временным: войти как `admin`,
сразу **Настройки → Сменить пароль**, затем **Настройки → Шифрование → Задать фразу**.

### Остальные аккаунты

Команды не нужны:

1. Администратор: **Настройки → Семья → Пригласить и управлять → Добавить человека → Создать ссылку**,
   отправить ссылку или показать QR.
2. Человек открывает ссылку, придумывает 6 цифр и попадает в чат «Семья». Ни логин, ни пароль, ни фраза
   ему не показываются.
3. На новом телефоне он открывает ту же ссылку и вводит тот же PIN: переписка сохраняется.
4. **Настройки → Уведомления → Включить.** На iPhone push работает только у приложения,
   добавленного на экран «Домой» (Safari → Поделиться → На экран «Домой»), iOS 16.4+.

Что важно знать:

- Ссылка личная и многоразовая для одного человека: она нужна и для нового телефона, и после сброса PIN.
  Её токен одноразовый — сервер списывает его при первой регистрации. Семидневного срока у сервера нет:
  старые токены отзывает клиент администратора, когда тот открывает приложение.
- Ключ переписки лежит в самой ссылке (во фрагменте адреса, в логи nginx он не попадает). У кого есть
  ссылка, тот задаёт PIN до первого входа или после сброса.
- PIN из шести цифр можно подобрать онлайн: сервер не ограничивает число попыток. Поэтому ссылку
  не пересылают другим.
- Ссылки лежат в незашифрованных account data администратора: владелец сервера может прочитать и их,
  и переписку.
- Сброс PIN: **Семья → Сбросить PIN**. Человек выходит на всех устройствах и задаёт новый PIN по той же
  ссылке, история сохраняется.
- Администратор по-прежнему входит по паролю и фразе восстановления; старые аккаунты тоже пользуются
  паролем.
- В `#family` может войти любой аккаунт этого сервера. Поэтому не включать федерацию и открытую регистрацию.
- Аккаунты, созданные раньше, в «Семью» сами не попадают: их нужно пригласить в комнату.

### Приглашения от участников (гости)

Любой участник семьи, не являющийся гостем, видит в **Настройки → Общие** строку «Пригласить»:
она открывает окно с полем «Как зовут», ссылкой (QR, копирование и системная отправка) и списком
своих активных ссылок с «Отозвать». Ссылка имеет вид `https://chat.<домен>/#/join/<код>`;
код генерирует шлюз, он одноразовый и живёт 7 дней; на каждого пригласившего — не больше
5 активных и 10 созданных за сутки.

Аккаунт по такой ссылке создаёт сам шлюз: в `.env` нужен `FAMILY_REGISTRATION_TOKEN`
(`openssl rand -hex 24`). Он же передаётся семейному homeserver как `CONTINUWUITY_REGISTRATION_TOKEN`;
секрет знают только шлюз и homeserver, в браузер он не попадает. Комната `#admins` и access token
администратора больше не нужны: обычные участники приглашают без администратора.

Гость вводит имя, латинский логин и PIN. Ключ шифрования создаётся на его устройстве, сервер видит
только пароль, выведенный из ключа и PIN. На новом телефоне гость входит тем же логином и PIN —
запись привязки создаётся шлюзом при регистрации.

При регистрации человек помечается гостем: ролей нет, в «Семью» он не добавляется, Minecraft закрыт;
метка «гость · пригласил <имя>» видна администратору в «Людях». Админ может нажать «Сделать полным»
или удалить гостя обычным «Удалить из Redline». Гость не видит строку «Пригласить», а сервер
возвращает 403 на попытку создать приглашение. Обычные личные чаты с гостями работают так же,
как с любыми участниками сервера.

После добавления токена пересобрать шлюз и перезапустить семейный homeserver:
`docker compose up -d --build push && docker compose restart continuwuity`.

## Обратный прокси

- [`proxy/Caddyfile.snippet`](proxy/Caddyfile.snippet) — `matrix.`, `chat.`, `minecraft.` и редирект с корня домена.
  Порт 3D-карты в блоке `minecraft.` (`/map/`) — подставить свой.
- [`proxy/haproxy.snippet`](proxy/haproxy.snippet) — если 443 приходит через SNI-роутер.
- DNS: `A`-записи `matrix.`, `chat.`, `minecraft.`, `www.` и самого `<домен>` на публичный адрес входа.
  Без записи корня старые ссылки и поиск не дойдут до редиректа.
- Ни один контейнер не слушает внешний интерфейс: только `127.0.0.1`.

## Push

Homeserver зовёт шлюз по внутреннему адресу `http://push:8080/_matrix/push/v1/notify` — этот URL
клиент записывает в pusher. Поэтому в `continuwuity.toml` из запрета на исходящие запросы в частные
сети вырезана ровно подсеть compose `10.89.0.0/24` (остальные частные адреса закрыты — защита от SSRF).
Если подсеть занята — поменять её в обоих файлах.

Шлюз сам ходит наружу в FCM (Chrome/Android), Mozilla, Apple и Windows. Если оттуда они недоступны —
`PUSH_PROXY=http://…` в `.env`. В зашифрованных комнатах сервер не видит текст: уведомление
«Новое сообщение» с именем отправителя и чата.

## Звонки (LiveKit)

Шлюз выдаёт браузеру короткоживущий JWT на комнату Matrix: токен подписывается на сервере,
секрет в клиент не попадает. Без переменных из `.env` маршрут `/api/call/token` отвечает 503,
остальной чат работает как раньше.

```bash
LIVEKIT_URL=wss://lk.redline.surf
LIVEKIT_ORIGINS="https://lk.redline.surf wss://lk.redline.surf"
LIVEKIT_API_KEY=<ключ из панели LiveKit>
LIVEKIT_API_SECRET=<секрет из панели LiveKit>
```

`LIVEKIT_API_KEY` и `LIVEKIT_API_SECRET` — пара из панели LiveKit, это настоящие секреты:
только `.env` на сервере, в репозиторий и в браузер их не писать. `LIVEKIT_URL` — адрес
WebSocket-сервера. `LIVEKIT_ORIGINS` — адреса для `connect-src` в CSP: обязательно указать
оба — и `https://`, и `wss://`, через пробел, например `"https://lk.redline.surf wss://lk.redline.surf"`.
Непустой `LIVEKIT_ORIGINS` также включает кнопки звонков в чате: без него `config.json`
содержит `"calls": false` и кнопки скрыты.

## Боты (Мари)

Бот — обычный аккаунт (создать по приглашению), его ID в `BOT_USERS`. Клиент показывает метку
«бот» и рисует его сообщения карточкой с красной кромкой.

Для личного помощника Мари (отдельный сервис на хосте): в `.env` задайте `MARI_OWNER` (MXID владельца,
которому показывается раздел «Мари» в чате; пусто — раздел скрыт) и `MARI_API` (адрес API Мари для Caddy,
по умолчанию `127.0.0.1:8765`). `docker-compose` публикует push-шлюз на `127.0.0.1:8092`, чтобы Мари на
хосте могла слать push через `POST /_matrix/push/v1/notify` (тип `surf.redline.mari`). В Caddy для
`chat.<домен>` добавьте маршрут `/mari/*` (см. `proxy/Caddyfile.snippet`).

Рекомендуемый формат сообщений бота — `m.notice` с HTML:

```json
{
  "msgtype": "m.notice",
  "body": "Погода: +12, облачно",
  "format": "org.matrix.custom.html",
  "formatted_body": "<h3>Погода</h3><p><b>+12°C</b>, облачно</p><ul><li>Утро: +8</li></ul>"
}
```

Разрешены теги из спецификации Matrix (`h1–h6 p div span br b strong i em u s del strike code pre
blockquote ul ol li a table thead tbody tr th td caption hr details summary font sub sup`) и атрибуты
`data-mx-color`/`data-mx-bg-color`/`data-mx-spoiler`; `class` — только `language-*` у `<code>`. Скрипты,
стили, картинки и обработчики событий вырезаются (список — `apps/chat/src/lib/html.ts`). `m.notice` не вызывает push у людей — бот,
которому нужно уведомление, шлёт `m.text`. Для своих типов сообщений в клиенте есть
`registerMessageRenderer` (`apps/chat/src/bots/registry.ts`).

## Обновление

```bash
git pull && cd deploy && docker compose up -d --build
docker compose restart continuwuity   # если менялся continuwuity.toml: up -d этого не замечает
```

Клиент — PWA: после деплоя открытые вкладки покажут «Доступно обновление».
`sw.js`, `index.html` и `config.json` отдаются с `no-cache`, ассеты с хешем — навсегда.

## Бэкап

Всё состояние сервера — том `continuwuity-data` (RocksDB). Копировать при остановленном контейнере:

```bash
docker compose stop continuwuity
docker run --rm -v redline-chat_continuwuity-data:/d -v "$PWD":/b alpine tar czf /b/continuwuity-$(date +%F).tgz -C /d .
docker compose start continuwuity
```

## Сайт RedHead

Сайт `https://redhead.redline.surf` — статика (собранный `apps/chat` с `redhead.html`) за nginx в стеке
`/opt/stacks/redhead-web` (nginx 127.0.0.1:8096, каталог `./dist`). Доступ — только владельцу, вход по Redline ID.

Обновление:

```bash
pnpm --filter @redline/chat build:redhead      # → apps/chat/dist-redhead
# скопировать содержимое dist-redhead в /opt/stacks/redhead-web/dist
docker restart redhead-web
```

### Офлайн

Сайт открывается без сети и без сервера (service worker `redhead-sw.js`, нужен один заход после выкладки).
Еда, вода, фото и заметки, сделанные без связи, копятся в очереди на телефоне (IndexedDB,
`apps/chat/src/redhead/outbox.ts`) и отправляются сами, когда открыт RedHead или чат. Кнопки под
сообщениями, билеты, режим и мут без связи не откладываются.

Caddy отдаёт без входа `/redhead-sw.js`, `/redhead.html`, `/theme.js`, `/icons/*` (блок `@shell`), иначе
service worker во фрейме не установится. Копия прежнего Caddyfile и данных:
`/root/backups/before-redhead-offline-2026-12-28/`; образы — тег `before-redhead-offline`.

Сервер: `request_id` хранится 30 дней (миграция `0017_idempotency.sql`), повтор не создаёт дубль;
поле `at` — время, когда запись сделана (принимается не старше 30 дней). Выкладывать сервер вместе с сайтом.

Caddy — блок `redhead.redline.surf` с `import redline_id`; `/mari/*` → `127.0.0.1:8765` (контейнер `redhead`).
Вход по Redline ID: в `/etc/redhead/redhead.env` задан `REDLINE_PROXY_USER_HEADER=Remote-User`. На
`chat.redline.surf` Caddy вырезает `Remote-User` (`request_header` и `header_up -Remote-User`) — не убирать.

Откат (бэкап: `/root/backups/before-redhead-site-2026-12-16/` — Caddyfile и redhead.env; образ
`redline-chat-redhead:before-site-2026-12-16`):

- вход по Redline ID отключить — закомментировать `REDLINE_PROXY_USER_HEADER` в `/etc/redhead/redhead.env`
  и выполнить `docker compose up -d --force-recreate redhead`;
- прежние конфиги Caddy и env — из бэкапа; образ — тегом `before-site-2026-12-16`.
- откат 18.12 (RedHead во фрейме чата): `docker tag redline-chat-chat:before-redhead-embed-2026-12-18 redline-chat-chat:latest` → `docker compose up -d --no-build chat`; Caddyfile.bak-2026-12-18-embed; статика сайта — `/root/backups/redhead-web-dist-2026-12-18-embed.tgz`.
