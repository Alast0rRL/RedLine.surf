-- Миграция 0001: схема этапов 0–1. Время везде — UTC в ISO-формате.

-- Настройки, которые владелец меняет на ходу (пояс, режимы)
CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Каждое входящее сообщение сохраняется сразу, ДО обработки.
-- UNIQUE не даёт задвоить сообщение, если Telegram пришлёт его повторно.
-- inbox_id заполняется, когда сообщение вошло в заметку (для альбома — несколько строк на одну заметку).
CREATE TABLE tg_updates (
    id             INTEGER PRIMARY KEY,
    chat_id        INTEGER NOT NULL,
    tg_message_id  INTEGER NOT NULL,
    media_group_id TEXT,
    raw_json       TEXT NOT NULL,
    received_at    TEXT NOT NULL,
    inbox_id       INTEGER REFERENCES inbox_messages(id),
    UNIQUE (chat_id, tg_message_id)
);
CREATE INDEX idx_tg_updates_unprocessed ON tg_updates(inbox_id) WHERE inbox_id IS NULL;

-- Очередь заметок для Obsidian. status: processing → pending → delivered (failed — сдались после повторов)
CREATE TABLE inbox_messages (
    id                  INTEGER PRIMARY KEY,
    chat_id             INTEGER NOT NULL,
    first_tg_message_id INTEGER NOT NULL,
    media_group_id      TEXT,
    kind                TEXT NOT NULL,
    received_at         TEXT NOT NULL,
    note_name           TEXT UNIQUE,
    markdown            TEXT,
    status              TEXT NOT NULL DEFAULT 'processing',
    attempts            INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT,
    next_attempt_at     TEXT,               -- когда повторить обработку после ошибки сети
    delivered_at        TEXT,
    UNIQUE (chat_id, first_tg_message_id)
);
CREATE INDEX idx_inbox_status ON inbox_messages(status);

-- Вложения заметки. status: ok | too_large | download_failed
CREATE TABLE inbox_attachments (
    id         INTEGER PRIMARY KEY,
    inbox_id   INTEGER NOT NULL REFERENCES inbox_messages(id),
    position   INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    subfolder  TEXT NOT NULL,
    file_name  TEXT NOT NULL,
    size_bytes INTEGER,
    sha256     TEXT,
    local_path TEXT,
    status     TEXT NOT NULL,
    UNIQUE (inbox_id, position)
);
-- Имя файла в подпапке уникально во всей очереди: иначе два «report.pdf» в одну секунду
-- столкнутся в хранилище
CREATE UNIQUE INDEX idx_attach_name ON inbox_attachments(subfolder, file_name);

-- Даты, для которых нужно перерисовать блок «# Мари» в ежедневной заметке.
-- version растёт при каждой пометке: ack со старой версией не снимает свежую пометку.
CREATE TABLE daily_notes_dirty (
    date         TEXT PRIMARY KEY,   -- YYYY-MM-DD
    status       TEXT NOT NULL,      -- dirty | synced
    version      INTEGER NOT NULL,
    changed_at   TEXT NOT NULL,
    delivered_at TEXT
);

-- Отправленные владельцу уведомления об ошибках (чтобы не повторять одно и то же)
CREATE TABLE notifications_sent (
    key     TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL
);
