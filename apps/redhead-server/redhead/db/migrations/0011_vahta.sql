-- Миграция 0011: режим «Вахта» (SPEC «Изменения 0.17»). Сам режим (вкл/выкл, прежний пояс) — в settings.
-- Здесь — проверки приёмов пищи на вахте: прошёл дедлайн завтрака/обеда/ужина, а еда не внесена —
-- Мари повторяет каждые 15 минут, пока еду не внесут или не нажмут «Не ел».
-- meal: breakfast | lunch | dinner (список и часы — в mari/vahta/service.py, MEALS).
-- status: open (ругаемся) | eaten (еда внесена) | skipped («Не ел») | expired (начался следующий приём
-- или вахту выключили — молча закрыли).
-- sends — сколько сообщений отправлено; next_at — когда следующее (UTC ISO), NULL — закрыто.
-- message_id — последнее сообщение с кнопками (у него кнопки убираем при повторе и закрытии).
CREATE TABLE vahta_checks (
    id         INTEGER PRIMARY KEY,
    local_date TEXT NOT NULL,      -- YYYY-MM-DD по поясу вахты
    meal       TEXT NOT NULL,
    status     TEXT NOT NULL,
    sends      INTEGER NOT NULL DEFAULT 0,
    next_at    TEXT,
    message_id INTEGER,
    created_at TEXT NOT NULL,
    closed_at  TEXT,
    UNIQUE (local_date, meal)
);
