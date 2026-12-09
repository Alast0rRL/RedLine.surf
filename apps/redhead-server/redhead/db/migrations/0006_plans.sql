-- Миграция 0006: план на день от вечернего кайдзена (SPEC «Изменения 0.13»).

-- План на дату. local_date — день, в который план приходит (ГГГГ-ММ-ДД, по поясу владельца).
-- send_time — «ЧЧ:ММ» из запроса; NULL — время берётся из настройки plan_time в момент отправки.
-- is_update — 1, если текст заменили после того, как прошлый уже пришёл: в сообщении будет
-- пометка «🔄 Обновлённый план». sent_at — когда план отправлен (UTC ISO), NULL — ещё нет.
CREATE TABLE plans (
    local_date TEXT PRIMARY KEY,
    text       TEXT NOT NULL,
    send_time  TEXT,
    is_update  INTEGER NOT NULL DEFAULT 0,
    sent_at    TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Отправленные напоминания о плане, чтобы не повторять их в тот же день и после перезапуска.
-- kind: kaizen — «КАЙДЗЕН!! 😈» вечером (local_date — дата этого вечера);
--       no_plan — «Вчера кайдзена не было, плана нет» утром (local_date — сегодняшняя дата).
CREATE TABLE plan_notices (
    kind       TEXT NOT NULL,
    local_date TEXT NOT NULL,
    sent_at    TEXT NOT NULL,
    PRIMARY KEY (kind, local_date)
);
