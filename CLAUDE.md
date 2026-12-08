# Redline — правила проекта для Claude Code

Читается автоматически в начале каждой сессии. Отвечать владельцу **только на русском** (код и идентификаторы — как есть).

## Что это
Единый репозиторий домашнего сервера [redline.surf](https://redline.surf) (GitHub `Alast0rRL/Redline`, ветка `main`,
папка `C:\Users\Hunter\Documents\Code\Redline`). Три подпроекта:

| Подпроект | Где | Что |
|---|---|---|
| **Redline Chat** | `apps/chat`, `apps/android`, `apps/push-gateway` | семейный мессенджер на Matrix (PWA + своя Android-оболочка), push-шлюз |
| **RedHead** | `apps/chat/src/redhead`, `apps/chat/src/styles/redhead.css` | личная помощница владельца (бывшая «Мари») — надстройка чата, видна **только владельцу** (`mariOwner` в конфиге) |
| **Redline Minecraft** | `apps/site` | сайт `minecraft.redline.surf` (FastAPI + Jinja + Tailwind) |

Общее: `packages/redline-ui` (дизайн-система), `deploy/` (docker compose дома), `scripts/` (бот «Баги», выкладка APK).

## Соседние папки (все в `C:\Users\Hunter\Documents\Code`)
| Папка | Что это |
|---|---|
| `Mari-v.2` | **бэкенд RedHead**: Python-бот Мари (GitHub `Alast0rRL/Mari-v.2`), API, напоминания, мониторинг. Там же ТЗ `SPEC.md` — источник истины по экрану RedHead (раздел 3 и «Изменения 3.0.1») |
| `Mari`, `mari-backup` | старьё — не менять и не запускать |
| `infra` | карта серверов, доступы, выкатка — смотреть туда, прежде чем гадать про хосты |

## RedHead: как связан с сервером
- Клиент ходит на `/mari/<name>` (`apps/chat/src/redhead/api.ts`) → Caddy (`deploy/proxy/Caddyfile.snippet`) →
  API Мари `/api/v1/redline/<name>` (`Mari-v.2/mari/api/server.py`). Доступ — по токену Matrix (`whoami` + `REDLINE_OWNER_MXID`).
- Пуши от Мари идут через `apps/push-gateway`, служебная «комната» `!mari:redline`, маршрут `#/redhead` (понимает и старый `#/mari`).
- **Специально оставлено «mari» ради совместимости с сервером:** пути API `/mari/*`, поле `mari` в пушах и `!mari:redline`,
  `mariOwner` / `MARI_OWNER`, звук и канал уведомлений `mari` (Android), `rl.mariSound.name`, события `surf.redline.mari.*`.
  Менять только вместе с `Mari-v.2` и push-шлюзом.
- Выкатка бэкенда — из `Mari-v.2`: `MARI_SSH=maksim@home bash tools/deploy.sh`.

## Выкатка
- Дома `/opt/redline` (checkout `main`), compose `/opt/redline/deploy`, проект `redline-chat`. Подробно — `deploy/README.md`,
  `infra/services/chat.md`, `infra/services/site.md`.
- Сторож багов `redline-bug-agent` на сервере сам коммитит в `main` и выкладывает чат — перед работой `git pull`.
- APK: `apps/android/sign.ps1`, затем `scripts/publish-apk.ps1` — всем только по слову владельца.

## Команды
- `pnpm install`
- `pnpm --filter @redline/chat dev` — http://localhost:5173 (нужен `apps/chat/public/config.json`, см. `config.example.json`)
- `pnpm --filter @redline/chat build` — typecheck + сборка; перед «готово» — запустить и показать результат.
- Сайт — см. README.

## Правила
- Русский: интерфейс, комментарии, коммиты. Один коммит — одна логичная правка.
- Требования к RedHead — из `Mari-v.2/SPEC.md`. Сверх ТЗ — предложить, не делать.
- Секреты (`.env`, `~\keys\`, `C:\Users\Hunter\.keys\`) не читать и не печатать.
