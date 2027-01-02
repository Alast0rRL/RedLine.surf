# Redline — правила проекта для Claude Code

Читается автоматически в начале каждой сессии. Отвечать владельцу **только на русском** (код и идентификаторы — как есть).

## Что это
**Redline — суперапп** (слово владельца, 15.12.2026): единое приложение и всё вокруг него. Его части —
чат с Android-оболочкой, помощница RedHead, сайт Minecraft и **домашний сервер** (панель Homepage
`home.redline.surf`, Dockge, Nextcloud, Obsidian). Задачи «про сервер» — тоже задачи Redline; где что стоит
и как настроено (Homepage, стеки `/opt/stacks`) — в `infra` (`hosts/home.md`, `TODO.md`).

Единый репозиторий домашнего сервера [redline.surf](https://redline.surf) (GitHub `Alast0rRL/Redline`, ветка `main`,
папка `C:\Users\Hunter\Documents\Code\Redline`). Три подпроекта:

| Подпроект | Где | Что |
|---|---|---|
| **Redline Chat** | `apps/chat`, `apps/android`, `apps/push-gateway` | семейный мессенджер на Matrix (PWA + своя Android-оболочка), push-шлюз |
| **RedHead** | `apps/chat/src/redhead`, `apps/chat/src/styles/redhead.css`, сервер `apps/redhead-server` (Python) | личная помощница владельца (бывшая «Мари») — надстройка чата, видна **только владельцу** (`mariOwner` в конфиге) |
| **Redline Minecraft** | `apps/site` | сайт `minecraft.redline.surf` (FastAPI + Jinja + Tailwind) |

Общее: `packages/redline-ui` (дизайн-система), `deploy/` (docker compose дома), `scripts/` (бот «Баги», выкладка APK).

## Соседние папки (все в `C:\Users\Hunter\Documents\Code`)
| Папка | Что это |
|---|---|
| `Mari-v.2` | **бывший** бэкенд RedHead — Telegram-бот Мари. **Выключен 09.12.2026**, код перенесён в `apps/redhead-server`; в Мари больше не править. Её `SPEC.md` пока остаётся ТЗ по экрану RedHead (раздел 3 и «Изменения 3.0.1») |
| `Mari`, `mari-backup` | старьё — не менять и не запускать |
| `infra` | карта серверов, доступы, выкатка — смотреть туда, прежде чем гадать про хосты |

Telegram-бот Ginger (@telegobsidibot) — `apps/ginger`: функции бывшей Мари в Telegram (считает RedHead, `/api/v1/ginger/*`) и пересылка заметок в Obsidian через очередь RedHead. Дома стоит отдельным compose-проектом в `/opt/ginger`, основной compose Redline его не пересобирает.

## RedHead: как связан с сервером
- Сервер — `apps/redhead-server` (пакет `redhead`, Python, без Telegram): еда, вода, напоминания, вахта, планы, здоровье,
  мониторинг, заметки Obsidian (очередь для забиралки на ПК). Запуск `python -m redhead run`, тесты `pytest -q`.
- Клиент ходит на `/mari/<name>` (`apps/chat/src/redhead/api.ts`) → Caddy (`deploy/proxy/Caddyfile.snippet`) →
  `127.0.0.1:8765` (контейнер `redhead`, сеть хоста) `/api/v1/redline/<name>`. Доступ — по токену Matrix (`whoami` + `REDLINE_OWNER_MXID`).
- Всё общение — в чате RedHead: команды текстом («помощь» — список), кнопки под сообщениями (`POST /mari/action`), пуши через `apps/push-gateway`
  (поле `section` открывает раздел: `#/redhead/water|food|monitor`).
- Дома: настройки `/etc/redhead/redhead.env` (вне git, секреты не печатать), данные — том `redline-chat_redhead-data`,
  модель — служба `redhead-opencode` (127.0.0.1:4096). Перенос с Мари и откат — `deploy/redhead/migrate-from-mari.sh cutover|rollback`.
- **Специально оставлено «mari» ради совместимости:** пути API `/mari/*`, поле `mari` в пушах и `!mari:redline`, `mariOwner` / `MARI_OWNER`,
  звук и канал уведомлений `mari` (Android), `rl.mariSound.name`, события `surf.redline.mari.*`, `redline_bot_mxid=@mari:redline.surf`.
  Переименовывать — одним изменением клиента, шлюза, сервера и APK.
- **Мут напоминаний** (`redhead/mute.py`, 21.12.2026): «мут» — статус и кнопки, «мут день» — до полуночи, на ночной смене вахты — до 10:00 (конец смены), «мут навсегда», «размут»; в шапке RedHead колокольчик рядом с режимом (`POST /mari/mute` day|forever|off, блок `mute` в `/dashboard`); кнопка «🔕 Тише до конца дня» под каждым напоминанием (`mu:day|forever|off`). Ключ `mute_until` в settings (UTC ISO или `forever`). Глушит обычные напоминания, проверки вахты и push окна еды (пропущенное закрывается «без ответа», после мута не догоняет); мониторинг, план и сводку не трогает.
- **Сон** (31.12.2026): `apps/mi-sleep` (дома `/opt/mi-sleep`, отдельный compose) раз в час берёт сон, шаги, пульс и тренировки из облака Xiaomi и шлёт в `POST /health` (id «mi-…» — главнее записей телефона); ключ Xiaomi — только в томе `mi-sleep_state`. Экран: модуль «Сон», `history?kind=sleep`, `#/redhead/sleep`.
- Качество сна: фазы, оценка Mi Fitness, пульс и кислород приходят из mi-sleep в `details` куска сна и лежат JSON в `hc_samples.label`; экран берёт `night.quality` и `usual` (среднее за 30 дней) из `history?kind=sleep`. Утреннее сообщение и досылка сна (`plans/morning.py`) — оценка и глубокий сон против обычного.
- **Калории** (31.12.2026): модель только раскладывает блюдо на продукты с граммами, калории складывает программа по справочнику `redhead/food/reference.json` (USDA и российские таблицы; `reference.py`). Порядок: названные калории → продукты владельца в базе `foods` → готовые составы частых блюд (`dishes.json`, без модели) → остальная база (прочное совпадение) → состав от модели → оценка модели с пометкой «неточно». Вес не назван — вилка и кнопки «Меньше / Обычная / Больше» (`m:p:<id>:s|n|l`); названный вес и «Обычная» запоминаются в `food_portions`. «Лазанья 245 ккал на 100 г» — цифры с упаковки, запоминаются в базе. «Яичница с курицей», «гречка с грибами» и опечатки в одну букву считает `recipe()` без модели (таблицы `ADDONS`, `SIDES`).
- **Добавки без модели** (31.12.2026): «салат с майонезом» = похожий продукт базы плюс добавка из `ADDONS` (`with_addons` в `food/reference.py`); заправка не прибавляется, если блюдо уже жирное (от 10 г на 100 г) или она входит в готовый состав.
- **Модель не отвечает** (31.12.2026): на фразу о еде модель получает не больше 22 с всего (Home ждёт 30 с), потом позиция пишется прикидкой (`source='guess'`, «на глаз»), фоновая задача уточняет её. Исчерпанный бесплатный лимит OpenCode виден только в `GET /session/status` (`type: retry`, `free_tier_limit`): сдаёмся за секунду и не спрашиваем до 15 минут. Повтор той же фразы без `request_id` после оборванного ожидания (15 минут) не создаёт вторую запись.
- **Время и режим** (31.12.2026): дома напоминания идут по поясу телефона (`POST /mari/tz`, ключ `phone_tz`), на вахте — UTC+5; если в календаре «ДОМ», а вахта включена раньше него, сервер сам возвращает «Дом» (`calendar_tick`).
- **Повторы напоминаний дома** (31.12.2026): вода и свои напоминания — каждые 30 минут до ответа или записи, без предела; повторяется только самое новое о том же; окно еды — push каждые 30 минут до записи, «Не ел» или конца приёма; с 23:00 до 5:00 повторов нет (`NIGHT_FROM`, `NIGHT_TO` в `reminders/service.py`). На вахте — по-прежнему каждые 15 минут, без предела.
- **Вибрация до ответа** (31.12.2026, Android 2.0.20+): push с `section` `water`/`meal` запускает службу `ReminderService`, она вибрирует без остановки и раз в 15 с спрашивает `GET /mari/nag` (`redhead/redline/nag.py`), не отвечено ли в другом месте. Подсказка про уведомления, батарею и автозапуск — `ReminderSetup.kt`, только владельцу.
- **Чат RedHead — лист снизу** (01.01.2027): свайп вверх тянет его за пальцем, кнопка поднимает, «Назад» опускает — `apps/chat/src/redhead-site/useChatSheet.ts` + `useSwipeMenu.ts` (`PullUp`). Переход рисуем сами, без View Transitions; пока лист в пути, смонтированы оба экрана.
- **Утренняя страница** (02.01.2027): `redhead.html?morning` → `src/redhead-site/morning/`, открывает `MorningActivity.kt` после пробуждения. К API не ходит и входа не требует: данные (`GET /mari/morning`, поле `page`, `plans/page.py`) кладёт приложение в `window.__rlMorning`, кнопки — адреса `redline-morning://…`. График ночи — `src/redhead/v3/SleepChart.tsx`. Три экрана (выбор владельца 02.01.2027): время, погода, сон с нехваткой и сессия строкой (плитки сроков и шкалу-спидометр владелец отверг); дела дня; «Не забудь» и вчера. Сроки и время дел берутся из Google Календаря: у задач Google времени нет, но задача со временем видна там событием с тем же именем.
- **Звук до ответа** (01.01.2027, Android 2.0.23): вместе с вибрацией `ReminderService` каждые 5 с повторяет звук RedHead из настроек на громкости уведомлений; в беззвучном режиме и в звонке — только вибрация.
- **Утреннее сообщение по пробуждению** (01.01.2027, Android 2.0.23): `WakeWatch.kt` считает простой телефона от погасшего экрана до разблокировки и спрашивает `GET /mari/wake` (правила — `redhead/redline/wake.py`: 4 ч достаточно, от 2 ч нужен ещё признак, без связи — только 4 ч), затем открывает `MorningActivity` с текстом `GET /mari/morning`. Только владельцу. Нужны разрешения «поверх других приложений» и, на Xiaomi, «открывать окна в фоне» — просит `ReminderSetup.kt`. Проверка на телефоне: сборка с `ORG_GRADLE_PROJECT_wakeTestMin=1`. Решения копятся в settings `wake_log`.
- Свайп вверх на главном экране RedHead открывает чат с ней (как кнопка справа), если экран прокручен до конца. Свайп вправо открывает боковое меню чата (`hooks/useSwipeMenu.ts` → `rl:open-side-menu`): касания внутри фрейма до страницы чата не доходят. Правки раскладки модулей на экране больше нет (31.12.2026), порядок берётся из сохранённого `redline_layout`.
- Старые данные на главном RedHead (01.01.2027): цифры из кэша старше 2,5 минуты бледные, сверху «Обновляю, данные за …» или «Сервер не отвечает» (запрос ждёт 20 с). В окне «Сон» ночь — одна полоса с часами, цвета фаз как в кольце.
- Главный экран RedHead (31.12.2026): «Сон» — широкая карточка с кольцом по фазам, напротив каждой «сколько было / норма» (`PHASE_NORM` — середина обычного диапазона взрослых от сна этой ночи); «+250 мл» — кнопка «+» в карточке воды, отдельного модуля `water250` нет; без даты вахты пишем «вахты нет в календаре».
- Отступы строки состояния Android чат передаёт фрейму RedHead сообщением `rl:redhead-insets`.
- Выкатка сервера: `cd /opt/redline/deploy && docker compose up -d --build redhead` (после `git pull`/bundle).
- Сайт RedHead — https://redhead.redline.surf (только владелец, вход Redline ID). Собирается из кода чата второй точкой входа: `apps/chat/redhead.html`, `src/redhead-site/`, `vite.redhead.config.ts`; `pnpm --filter @redline/chat build:redhead` → `apps/chat/dist-redhead`. Экраны общие с чатом (`src/redhead/*`), клиента берут из `RedHeadClientContext` (`src/redhead/clientContext.tsx`); в сайт не тащить matrix-js-sdk (лёгкие модули `lib/personalLink.ts`, `state/matrixCtx.ts`, `lib/sideMenu.ts`).
- Дома: статика — стек `/opt/stacks/redhead-web` (nginx 127.0.0.1:8096, `./dist`); обновить — собрать dist-redhead, скопировать в `./dist`, `docker restart redhead-web`. Caddy: блок `redhead.redline.surf` с `import redline_id`, `/mari/*` → 8765.
- Вход по Redline ID на сервере: `REDLINE_PROXY_USER_HEADER=Remote-User` в `/etc/redhead/redhead.env`; принимается только localpart владельца. На `chat.redline.surf` Caddy вырезает `Remote-User` (`request_header` и `header_up -Remote-User`) — не убирать, иначе подделка владельца.
- С 18.12.2026 в чате и Android-приложении RedHead — это сайт redhead.redline.surf во фрейме (`apps/chat/src/screens/RedHeadFrame.tsx`), только владельцу (`mariOwner`). Своих экранов RedHead в сборке чата нет; код экранов (`src/redhead/*`) собирается только в сайт (`build:redhead`). Правки RedHead → пересобрать и выложить сайт, APK не нужен.
- Вход во фрейме: чат передаёт сайту Matrix-токен владельца через postMessage (только origin сайта), сайт шлёт его как Bearer; в Caddy на redhead.redline.surf запросы `/mari/*` с Bearer идут без Redline ID (проверяет RedHead), страница с `Sec-Fetch-Dest: iframe`, `/assets/*`, `/redhead-sw.js`, `/redhead.html`, `/theme.js`, `/icons/*` (нужно для офлайна, 28.12) — без Redline ID (код без данных), остальное — через Redline ID. Встраивание разрешено только chat/home (`frame-ancestors`), в CSP чата `frame-src https://redhead.redline.surf`.
- Откат 18.12: `docker tag redline-chat-chat:before-redhead-embed-2026-12-18 redline-chat-chat:latest` → `docker compose up -d --no-build chat`; Caddyfile.bak-2026-12-18-embed; статика сайта — /root/backups/redhead-web-dist-2026-12-18-embed.tgz.
- ТЗ сайта и следующие этапы (виджеты для чата и Home, шлюз уведомлений, Мари в приложении — с сайта): Claude Doc https://claude.ai/artifact/8oBCeqnwe9soGpyJ5uYEVx

## Выкатка
- Дома `/opt/redline` (checkout `main`), compose `/opt/redline/deploy`, проект `redline-chat`. Подробно — `deploy/README.md`,
  `infra/services/chat.md`, `infra/services/site.md`.
- Сторож багов `redline-bug-agent` на сервере сам коммитит в `main` и выкладывает чат — перед работой `git pull`.
- APK: `apps/android/sign.ps1`, затем `scripts/publish-apk.ps1` — всем только по слову владельца.
- Дополнения приложения (2.0.16+, только владелец, подписанные пакеты, Redline Home) — `apps/addons/README.md`.

## Бот «Баги» (@bugs:redline.surf)
- Баги присылают в личку бота. Прочитать: `node scripts/bugs.mjs` (новые; `--all` — все), вложения — `bug-reports/` (личные данные, не в git).
- **Исправленный баг из чата удаляется.** После выкладки — `node scripts/bugs.mjs --done "итог" <event_id>…`: итог автору
  и удаление сообщений о баге. Неисправленное / ждущее ответа не удалять — `--reply <event_id> "текст"`.
- Сторож на сервере (`scripts/bug-agent.mjs`) удаляет баг и итог, когда автор отвечает «ок»; «откати» — откат.
  Баг, который сторож уже «Взял в работу», вручную не брать.

## Команды
- `pnpm install`
- `pnpm --filter @redline/chat dev` — http://localhost:5173 (нужен `apps/chat/public/config.json`, см. `config.example.json`)
- `pnpm --filter @redline/chat build` — typecheck + сборка; перед «готово» — запустить и показать результат.
- Сайт — см. README.

## Правила
- Русский: интерфейс, комментарии, коммиты. Один коммит — одна логичная правка.
- Требования к RedHead — из `Mari-v.2/SPEC.md`. Сверх ТЗ — предложить, не делать.
- Секреты (`.env`, `~\keys\`, `C:\Users\Hunter\.keys\`) не читать и не печатать.

## Экономия токенов (обязательно)
- Кодинг, поиск по коду, чтение многих файлов, тесты/сборки — **сначала через OpenCode** (`mcp__opencode__opencode_task`, модель `opencode/big-pickle`, бесплатно). Claude — только оркестратор: план, дизайн-решения, правки в 1–2 файла, финальный ответ.
- Исследование — `read_only: true`; реализация — точный бриф (файлы, поведение, ограничения, как проверить, что вернуть); продолжение — тот же `session_id`.
- Если OpenCode упал/таймаут/дважды дал неверный результат — субагенты Claude: `scout` (поиск), `runner` (команды), `worker` (код), `reviewer` (проверка диффа).
- После правок OpenCode — смотреть `git diff` самому или через `reviewer`; его «готово» не принимать на веру.
- Не опрашивать процессы в цикле, не перечитывать уже прочитанное, секреты в брифы не класть.
