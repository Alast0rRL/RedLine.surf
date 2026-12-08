# RedHead — правила проекта для Claude Code

Читается автоматически в начале каждой сессии. Отвечать владельцу **только на русском** (код и идентификаторы — как есть).

## Что это
RedHead — личная помощница владельца (бывшая «Мари»), «как Redline, но RedHead». Этот репозиторий — **форк
Redline** (копия `RedLine.surf` со всей историей, 08.12.2026): тот же семейный мессенджер на Matrix, но в центре —
экран RedHead (бывший экран «Мари 3.0»). Владелец один; раздел RedHead виден только ему (`mariOwner` в конфиге).

Репозиторий **только локальный**: на GitHub его нет, `origin` не задан. Без слова владельца не создавать
удалённый репозиторий и не пушить.

## Семья проектов — где что лежит (все в `C:\Users\Hunter\Documents\Code`)

| Папка | Что это | Роль для RedHead |
|---|---|---|
| `RedHead` (здесь) | форк Redline, фронтенд RedHead | экран, 3D-комната, мысли, чат с RedHead — **клиентская часть** |
| `RedLine.minecraft` | головной проект **Redline** (GitHub `Alast0rRL/RedLine.surf`, ветка `feat/monorepo-chat`) | родитель: чат, push-шлюз, сайт Minecraft, дизайн-система, Android-оболочка. Здесь remote `redline` → туда |
| `Mari-v.2` | **предшественница и мозг RedHead**: Python-бот Мари (GitHub `Alast0rRL/Mari-v.2`, по ТЗ переименуется в `Mari-v3`) | **серверная часть**: API, база, напоминания, еда/вода, мониторинг, Telegram-бот (запасной канал). Там же ТЗ `SPEC.md` («Мари 3.0», изменения 3.0.1 — имя RedHead) — источник истины по требованиям к RedHead |
| `Mari` | Мари v1 (FastAPI-веб, устарела) | только читать, **не менять и не запускать** |
| `mari-backup` | старая резервная копия | не трогать |
| `infra` | карта серверов, доступы, выкатка (`CLAUDE.md`, `hosts/*.md`, `services/*.md`) | сначала смотреть туда, прежде чем гадать про хосты |

### Как части связаны
- Клиент RedHead ходит на `/mari/<name>` (`apps/chat/src/redhead/api.ts`) → Caddy на домашнем сервере
  (`deploy/proxy/Caddyfile.snippet`) → API Мари `/api/v1/redline/<name>` (`Mari-v.2/mari/api/server.py`).
  Доступ — по токену Matrix (`whoami` + `REDLINE_OWNER_MXID` на сервере Мари).
- Пуши от Мари идут через push-шлюз Redline (`apps/push-gateway`), служебная «комната» `!mari:redline`,
  маршрут `/#/mari` (клиент понимает и `#/mari`, и новый `#/redhead`).
- Сервер Мари: systemd `/opt/mari` на домашнем сервере (Tailscale-хост `home`); выкатка бэкенда — из
  `Mari-v.2`: `MARI_SSH=maksim@home bash tools/deploy.sh` (не `home` — там root). Redline Chat там же:
  docker compose `/opt/redline/deploy`. Подробности — `infra/services/chat.md`, `infra/hosts/home.md`.

## Что переименовано, а что нет (08.12.2026)
- Переименовано: папка `apps/chat/src/mari` → `apps/chat/src/redhead`, компоненты (`RedHeadHome`, `RedHeadScreen`,
  `RedHeadAvatar`), CSS-классы (`rh3-*`, `rh-*`), маршруты `#/redhead…`, тексты интерфейса, имя приложения (PWA/HTML), README.
- **Специально оставлено «mari» ради совместимости с работающим сервером:** пути API `/mari/*`, поле `mari` в пушах
  и `!mari:redline`, ключ конфига `mariOwner` / `MARI_OWNER`, звук и канал уведомлений `mari` (Android),
  `rl.mariSound.name`, события `surf.redline.mari.*`. Менять только вместе с `Mari-v.2` и push-шлюзом.
- Не переименовано: Android-оболочка (`apps/android`, пакет `surf.redline.chat`), push-шлюз, deploy, сайт.
  Пока applicationId тот же — APK RedHead **заменит** Redline на телефоне. Перед первой сборкой APK RedHead
  сменить applicationId (и спросить владельца).

## Осторожно — общий прод
- **Своего прода у RedHead нет.** Выкатка из этой папки по инструкциям Redline (`deploy/`, `/opt/redline/deploy`,
  `docker compose up -d --build chat`) **перезапишет chat.redline.surf у всей семьи**. Без прямого слова
  владельца ничего отсюда на сервер не выкатывать и APK (`scripts/publish-apk.ps1`) не публиковать.
- Сторож багов Redline (`redline-bug-agent` на сервере) коммитит в `RedLine.surf`, не сюда.
- Общие исправления чата забирать из Redline: `git fetch redline && git merge redline/feat/monorepo-chat`
  (конфликты — в основном `apps/chat/src/redhead`, `App.tsx`, `useHashRoute.ts`).

## Команды
- `pnpm install`
- `pnpm --filter @redline/chat dev` — http://localhost:5173 (нужен `apps/chat/public/config.json`, см. `config.example.json`)
- `pnpm --filter @redline/chat build` — typecheck + сборка; перед «готово» — запустить и показать результат.

## Правила (унаследованы от Redline и Мари)
- Русский: интерфейс, комментарии, коммиты. Один коммит — одна логичная правка.
- Требования к экрану — из `Mari-v.2/SPEC.md` (раздел 3 и «Изменения 3.0.1»). Сверх ТЗ — предложить, не делать.
- Секреты (`.env`, `~\keys\`, `C:\Users\Hunter\.keys\`) не читать и не печатать.
- В настоящий Obsidian и Google Таблицу в тестах не писать.
- Android: своя Kotlin-оболочка, не TWA/браузер; новый APK — сначала владельцу по adb, всем — только по его слову.
