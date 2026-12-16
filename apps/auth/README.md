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
| POST | `idp/decide` | только RedHead: localhost, без `X-Forwarded-For`, Bearer `hook_token` |
| GET | `me` | пользователь, входы, остаток резервных кодов |
| POST | `sessions/revoke`, `logout`, `backup/regenerate` | управление входами |

## Переменные
`PORT` (9092), `HOST`, `STATIC_DIR`, `CHAT_URL`, `DATA_DIR` (/data), `ALLOWED_USERS` (admin), `COOKIE_NAME` (rl_id),
`COOKIE_DOMAIN` (redline.surf), `SESSION_DAYS` (7), `LOGIN_URL`, `REDHEAD_URL` (http://127.0.0.1:8765),
`HOOK_TOKEN_FILE` (пусто — без подтверждения в RedHead), `DISABLE_2FA=1` — аварийно только PIN.

RedHead: `REDLINE_ID_HOOK_TOKEN` (тот же токен) и `REDLINE_ID_URL` в `/etc/redhead/redhead.env`.

## Команды
- Тесты: `node --test apps/auth/lib.test.mjs`
- Сброс 2FA (сервер остановлен): `node server.mjs reset-2fa <user>`
- Сборка: `docker build -f apps/auth/Dockerfile -t redline-auth .` (из корня репозитория)
