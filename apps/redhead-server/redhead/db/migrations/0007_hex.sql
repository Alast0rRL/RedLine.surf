-- Миграция 0007: шестиугольник здоровья (SPEC «Изменения 0.14»).

-- Показатели дня для шестиугольника. Одна строка — один показатель за один день.
-- local_date — день (ГГГГ-ММ-ДД, по поясу владельца); для сна — день, в который владелец проснулся.
-- key — имя показателя (список и пределы — mari/hex/score.py, METRICS): veg_fruit_g, salt_g, steps,
--       sleep_start, mood и т. д.; value — число (время сна — минуты от полуночи, 23:30 → 1410).
-- source — откуда пришло: kaizen (POST /hex с ноутбука) или manual (/sleep, /workout в боте).
-- Повторная запись того же показателя за тот же день заменяет значение (кайдзен прислал итог дня).
CREATE TABLE hex_metrics (
    local_date TEXT NOT NULL,
    key        TEXT NOT NULL,
    value      REAL NOT NULL,
    source     TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (local_date, key)
);

-- Медицина: дата последнего визита к терапевту и последней проверки каждого показателя.
-- item: therapist, pressure, glucose, cholesterol, bmi, blood (см. score.py, MED_ITEMS);
-- last_date — ГГГГ-ММ-ДД. Хранится только последняя дата: для оси важна «давность».
CREATE TABLE hex_med (
    item       TEXT PRIMARY KEY,
    last_date  TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
