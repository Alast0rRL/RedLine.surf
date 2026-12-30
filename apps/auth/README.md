# Redline ID (apps/auth)

Единый вход на сайты Redline через Caddy `forward_auth`. Node 24, без зависимостей.
Как стоит на сервере, сброс 2FA и план переключения — `infra/services/redline-id.md`.

## Вход
1. Логин и PIN чата (`${CHAT_URL}/api/phone/login`), пускает только `ALLOWED_USERS`.
2. Второй фактор: подтверждение числом в RedHead (если задан `HOOK_TOKEN_FILE`), код TOTP или резервный код.
   Первый вход без TOTP — настройка (QR + проверочный код), затем 10 резервных кодов.
3. Сессия на сервере (`DATA_DIR/state.json`), кука `COOKIE_NAME` на `COOKIE_DOMAIN`, `SESSION_DAYS` (7).

## API (`/auth/api/…`)
| Метод | Путь | Что |
|---|---|---|
| GET | `verify[?max_age=сек]` | для Caddy: 200 + `Remote-User` или 302 на вход (`reauth=1`, если вход устарел) |
| POST | `login` | `{login,pin}` → `{step:'mfa',number,push}` / `{step:'enroll',secret,otpauth}` |
| GET | `mfa/status` | ждём подтверждения в RedHead |
| POST | `mfa/totp`, `mfa/backup` | `{code}` |
| POST | `idp/decide` | только RedHead: localhost, без `X-Forwarded-For`, Bearer `hook_token`; принимает `mfa` и `stepup` |
| GET | `me` | пользователь, входы, остаток резервных кодов |
| POST | `sessions/revoke`, `logout`, `backup/regenerate` | управление входами |

Все новые endpoint'ы требуют действующую сессию; POST — заголовки `X-Home: 1` и `Content-Type: application/json`.
Записи привязаны к хешу сессии (чужая сессия получает 404).

### Step-up (подтверждение одного действия, 2 минуты)
| Метод | Путь | Что |
|---|---|---|
| POST | `stepup/start` | `{}` → `{id,number,push,totp,passkey}`; один активный запрос на сессию |
| GET | `stepup/status?id=` | `{status:'waiting'\|'approved'\|'denied'\|'expired'}` |
| POST | `stepup/totp` | `{id,code}` → одобрить TOTP (запоминает сильное подтверждение) |
| POST | `stepup/passkey` | `{id,credential}` → одобрить отпечатком (сильное подтверждение не ставит) |
| POST | `stepup/consume` | `{id}` → только localhost без `X-Forwarded-For`, без `X-Home`: `{ok:true,user,method}`, одноразово |

### Passkeys (WebAuthn)
Регистрация доступна в течение 5 минут после подтверждения step-up через TOTP или число в RedHead.
Максимум 5 ключей на пользователя, счётчик подписи проверяется при каждом входе.

| Метод | Путь | Что |
|---|---|---|
| POST | `passkey/register/options` | `{}` → `{challenge,rpId,user,excludeCredentials}` |
| POST | `passkey/register` | `{credential:{id,clientDataJSON,authenticatorData,publicKey,alg}}`, `alg`: -7 / -257 |
| GET | `passkey/list` | `{count}` |
| POST | `passkey/remove` | удалить все ключи пользователя (сессия) |
| POST | `passkey/login/options` | без сессии → `{id,challenge,rpId}`, живёт 2 минуты |
| POST | `passkey/login` | `{id,credential}` → сессия и кука; challenge одноразовый |

Вход по ключу (кнопка «Войти ключом») заменяет PIN и число: ключ требует само устройство и проверку
пользователя (Windows Hello, отпечаток). Добавить ключ такой вход не позволяет без подтверждения числом или TOTP.
Привязанный ключ подходит и для step-up («Позвонить домой»).

## Вход с домашнего компьютера (один клик)
Без PIN, числа и ключа. Работает только когда запрос пришёл в Caddy на отдельный порт (`DEVICE_LOGIN_PORT`), который
слушает 127.0.0.1 и открыт nft одной учётке. Caddy кладёт порт в `X-Redline-Local` (`header_up`, перезаписывает клиентский).
Кука такой сессии без этого заголовка не действует. Эта сессия не может менять ключи, TOTP и резервные коды.
`GET device` → `{available}`, `POST device/login`, `POST device/toggle {enabled}` (выключить можно откуда угодно, включить — из обычного входа).

## Переменные
`DEVICE_LOGIN_PORT`, `DEVICE_LOGIN_USER` (пусто — выключено), `PORT` (9092), `HOST`, `STATIC_DIR`, `CHAT_URL`, `DATA_DIR` (/data), `ALLOWED_USERS` (admin), `COOKIE_NAME` (rl_id),
`COOKIE_DOMAIN` (redline.surf), `SESSION_DAYS` (7), `LOGIN_URL`, `REDHEAD_URL` (http://127.0.0.1:8765),
`HOOK_TOKEN_FILE` (пусто — без подтверждения в RedHead), `DISABLE_2FA=1` — аварийно только PIN,
`WEBAUTHN_RP_ID` (home.redline.surf), `WEBAUTHN_ORIGIN` (https://home.redline.surf).

RedHead: `REDLINE_ID_HOOK_TOKEN` (тот же токен) и `REDLINE_ID_URL` в `/etc/redhead/redhead.env`.

## Лёгкая версия для старого Safari (iPad 4, iOS 10.3.4)

Файлы `apps/auth/lite/` (`index.html`, `lite.js`, `lite.css`, `icon.png`) — отдельная страница входа без сборки и без современных JS/CSS-фич.
Сервер отдаёт её на `/auth/` (и `/auth/index.html`) для старого iOS User-Agent (< 13.4); обычные браузеры получают основную страницу.
`/auth/lite/*` отдаёт только эти 4 файла (allowlist), остальное — 404.

## Команды
- Тесты: `node --test apps/auth/`
- Сброс 2FA (сервер остановлен): `node server.mjs reset-2fa <user>`
- Сборка: `docker build -f apps/auth/Dockerfile -t redline-auth .` (из корня репозитория)

## Доступ по ролям (26.12.2026)

| Кто | Что открывается за Redline ID |
|---|---|
| Владелец (`ALLOWED_USERS`) | все сайты |
| Роль «семья» (назначается в чате) | только `home.redline.surf` (`FAMILY_HOSTS`) |
| Остальные, в том числе роль Minecraft и гости по ссылке | ничего |

- Роль приходит из чата в ответе на вход по PIN (`roles: ["family"]`, только явно выданная) и запоминается в `state.json`.
  Забранная роль действует со следующего входа по PIN этого человека; открытая сессия живёт до 7 дней.
- `/auth/api/verify` пускает семью только при `X-Forwarded-Host` из `FAMILY_HOSTS`; без заголовка — 403.
- Ключи входа (passkey) — только у владельца. Вход семьи подтверждает владелец числом в RedHead.
- Home сам закрывает семье `/api/redhead/*`, `/api/monitor` и вход в Уфанет; камера подъезда, погода и комната открыты.

## Redline Home на старом Safari (iPad 4, iOS 10.3.4)

`apps/home/legacy/build.mjs` собирает обычную Home-страницу из тех же исходников (`apps/home/index.html`, `home.js`, `home.css`, `packages/redline-ui/src`) в совместимый с iOS 10 бандл `legacy/index.html`, `legacy.js`, `legacy.css` (полифиллы, даунгрейд CSS, заглушки тяжёлых анимаций на этапе сборки). Modern-версия не меняется.
Сервер Home отдаёт `legacy/index.html` на `/` и `/index.html` для старого iOS User-Agent (< 13.4) и раздаёт ассеты `/legacy/*`; `/lite` и `/lite/` редиректят на `/`. Dockerfile Home собирает legacy-бандл в отдельном этапе и копирует его в `/app/legacy/`.
Команда сборки: `cd apps/home/legacy && npm install && node build.mjs <repoRoot> <outDir>`.
