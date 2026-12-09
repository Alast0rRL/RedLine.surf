-- Миграция 0003: напоминания (этап 3, SPEC 7.4, 8). Время — UTC ISO; local_date/slot — день и
-- время срабатывания по поясу владельца (по ним срабатывание узнаётся при перезапуске).

-- Напоминание. kind: food | water | workout | custom.
-- times — время(ена) «ЧЧ:ММ» через запятую, по возрастанию; days — дни недели цифрами ISO
-- (1 — понедельник … 7 — воскресенье), например «12345» — будни.
-- repeat_every_min — интервал повтора, 0 — повторов нет; repeat_max — сколько раз повторить.
-- snooze_min — на сколько откладывает кнопка «⏰ Отложить». water_ml — сколько воды записать
-- по «✅ Выполнено» (только у воды).
-- active_from — с какого момента напоминание срабатывает: время создания или последней смены
-- времени/дней. Срабатывания раньше него не отправляются (создал в 10:00 напоминание на 9:00 —
-- сегодняшнее 9:00 не придёт задним числом).
-- deleted_at — мягкое удаление: история срабатываний остаётся для статистики.
CREATE TABLE reminders (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL,
    text             TEXT NOT NULL,
    times            TEXT NOT NULL,
    days             TEXT NOT NULL,
    enabled          INTEGER NOT NULL DEFAULT 1,
    repeat_every_min INTEGER NOT NULL DEFAULT 30,
    repeat_max       INTEGER NOT NULL DEFAULT 3,
    snooze_min       INTEGER NOT NULL DEFAULT 15,
    water_ml         INTEGER,
    active_from      TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    deleted_at       TEXT
);

-- Срабатывание напоминания (SPEC 7.4: статусы для статистики).
-- status: pending (отправлено или ждёт отправки, ответа нет) | snoozed (отложено) — открытые;
-- done | skipped | missed — закрытые. missed — без ответа: кончились повторы, кончился день
-- или сервер был выключен дольше окна опоздания.
-- sends — сколько сообщений отправлено с последнего «отложить» (первое + повторы).
-- next_at — когда следующее действие (отправить или закрыть как missed); NULL — закрыто.
-- message_id — последнее сообщение бота с кнопками (у него их убираем при повторе и ответе).
-- snoozes — сколько раз нажали «⏰ Отложить» (статус snoozed временный, а для статистики
-- нужно знать, что откладывали).
CREATE TABLE reminder_events (
    id          INTEGER PRIMARY KEY,
    reminder_id INTEGER NOT NULL REFERENCES reminders(id),
    local_date  TEXT NOT NULL,       -- YYYY-MM-DD
    slot        TEXT NOT NULL,       -- ЧЧ:ММ
    status      TEXT NOT NULL,
    sends       INTEGER NOT NULL DEFAULT 0,
    next_at     TEXT,
    message_id  INTEGER,
    snoozes     INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    answered_at TEXT,
    UNIQUE (reminder_id, local_date, slot)
);
CREATE INDEX idx_rem_events_next ON reminder_events(next_at) WHERE next_at IS NOT NULL;
CREATE INDEX idx_rem_events_day ON reminder_events(local_date);
