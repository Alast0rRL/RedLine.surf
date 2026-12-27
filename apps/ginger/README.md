# Ginger

Telegram-бот, который сохраняет каждое сообщение в очередь доставки в Obsidian.

## Зачем

Старый бот Мари выключен 09.12.2026, а приём сообщений из Telegram в RedHead не переносили.
Ginger делает только его: без еды, напоминаний и HTTP API. Он пишет в БД и папку медиа
`redhead-server` (та же схема), а redhead отдаёт очередь ноутбуку. Когда ноутбук сохранил
заметку, Ginger удаляет исходные сообщения из чата.

## Настройки

Переменные окружения, на сервере — `/etc/ginger/ginger.env`.

| Переменная | По умолчанию | Что это |
|---|---|---|
| `BOT_TOKEN` | обязательна | токен бота |
| `ALLOWED_USER_IDS` | обязательна | разрешённые Telegram ID через запятую |
| `TELEGRAM_API_BASE` | пусто | адрес локального сервера Bot API |
| `TELEGRAM_API_LOCAL` | `false` | сервер запущен с `--local` |
| `MAX_DOWNLOAD_MB` | пусто: `2000` с локальным сервером, иначе `20` | лимит файла |
| `DATA_DIR` | `/data` | `redhead.db` и `media/` |
| `OBSIDIAN_INBOX_REL` | `0. Inbox/Telegram` | папка заметок в хранилище |
| `DEFAULT_TZ` | `Asia/Yekaterinburg` | часовой пояс |
| `LOG_LEVEL` | `INFO` | уровень логов |

## Развёртывание

1. Redhead уже запущен (том `redline-chat_redhead-data`), systemd-служба `telegram-bot-api` включена.
2. Скопировать `apps/ginger` в `/opt/ginger` на home, заполнить `/etc/ginger/ginger.env`.
3. `cd /opt/ginger && docker compose up -d --build`

Если группа файлов `/var/lib/mari/tg-bot-api` не 970, задайте `MARI_GID`.

## Тесты

`python -m pytest -q` из `apps/ginger` (нужен соседний `../redhead-server`).

## Что ещё знать

- Сообщение удаляется из чата, когда заметка дошла до ноутбука. Если файл не скачался, сообщение остаётся в Telegram.

## Функции Мари

Команды, кнопки, еда, вода, настройки и напоминания снова работают в Telegram. Считает сервер
RedHead (`/api/v1/ginger/*`, токен `DELIVERY_TOKEN`), поэтому база одна с приложением. В
`ginger.env` нужен `DELIVERY_TOKEN` из `redhead.env`; без него бот только складывает заметки.
Напоминания по умолчанию приходят в RedHead; переключатель в «⚙️ Настройки» переносит их в Telegram.
