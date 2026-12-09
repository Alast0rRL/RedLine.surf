-- Миграция 0002: еда и вода (этап 2, SPEC 7.2–7.3, 8). Время — UTC ISO; local_date/local_time —
-- дата и время по поясу владельца НА МОМЕНТ события (SPEC 7.7): смена пояса потом их не двигает.

-- База продуктов: КБЖУ на 100 г. name_norm — название для поиска (нижний регистр, ё → е).
-- piece_g — вес одной штуки (яйцо, сосиска); serving_g — обычная порция без указания количества
-- (стакан чая, кофе). source: kaizen | v1 (стартовая база) | llm (оценка модели) | user (запомнил владелец)
CREATE TABLE foods (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    name_norm  TEXT NOT NULL UNIQUE,
    kcal       REAL NOT NULL,
    p          REAL NOT NULL,
    f          REAL NOT NULL,
    c          REAL NOT NULL,
    piece_g    REAL,
    serving_g  REAL,
    samples    INTEGER NOT NULL DEFAULT 0,
    source     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Синонимы: начало слова (или нескольких слов), по которому находится продукт: «гречк» → Гречка варёная
CREATE TABLE food_synonyms (
    synonym TEXT PRIMARY KEY,
    food_id INTEGER NOT NULL REFERENCES foods(id)
);

-- Порция: одно сообщение владельца о еде («хочу 2 яйца и гречку»). Позиции — в food_entries.
-- card_message_id — сообщение бота с оценкой и кнопками (его правим/убираем кнопки).
-- auto_confirm_at — когда черновик подтвердится сам (SPEC 7.3 п. 5), NULL — не ждёт.
-- status — как у позиций (см. ниже); у позиций он совпадает, кроме удалённых по одной.
CREATE TABLE food_meals (
    id              INTEGER PRIMARY KEY,
    chat_id         INTEGER NOT NULL,
    status          TEXT NOT NULL,
    card_message_id INTEGER,
    created_at      TEXT NOT NULL,
    local_date      TEXT NOT NULL,     -- YYYY-MM-DD
    local_time      TEXT NOT NULL,     -- ЧЧ:ММ
    meal_name       TEXT NOT NULL,     -- Завтрак | Обед | Ужин | Перекус (колонка B таблицы)
    auto_confirm_at TEXT
);
CREATE INDEX idx_meals_auto ON food_meals(auto_confirm_at) WHERE auto_confirm_at IS NOT NULL;

-- Позиции еды. status: draft → confirmed | auto_confirmed; cancelled (отмена черновика); deleted (мягкое удаление).
-- source: base (цифры из базы) | llm (оценка модели) | pending (модель недоступна — досчитать позже).
-- amount/unit — количество, как его понял разбор (2 pcs, 150 g); grams — в граммах.
-- grams NULL — количество не понято, позиция не входит в итоги, пока владелец не укажет граммы.
-- kcal100…c100, piece_g — цифры продукта на момент записи: правка порции пересчитывается по ним,
-- и последующая правка базы продуктов не меняет прошлые записи.
-- sync_version растёт при каждом изменении; synced_version — что уже выгружено в Google Таблицу.
CREATE TABLE food_entries (
    id             INTEGER PRIMARY KEY,
    meal_id        INTEGER NOT NULL REFERENCES food_meals(id),
    position       INTEGER NOT NULL,
    product        TEXT NOT NULL,
    amount         REAL,
    unit           TEXT,
    qty_text       TEXT NOT NULL,
    grams          REAL,
    kcal100        REAL,
    p100           REAL,
    f100           REAL,
    c100           REAL,
    piece_g        REAL,
    serving_g      REAL,
    kcal           INTEGER,
    p              REAL,
    f              REAL,
    c              REAL,
    source         TEXT NOT NULL,
    food_id        INTEGER REFERENCES foods(id),
    status         TEXT NOT NULL,
    local_date     TEXT NOT NULL,
    local_time     TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    sync_version   INTEGER NOT NULL DEFAULT 1,
    synced_version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_food_date ON food_entries(local_date);
CREATE INDEX idx_food_meal ON food_entries(meal_id);
CREATE INDEX idx_food_unsynced ON food_entries(id) WHERE sync_version > synced_version;

-- Вода. status: ok | deleted
CREATE TABLE water_entries (
    id         INTEGER PRIMARY KEY,
    ml         INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'ok',
    local_date TEXT NOT NULL,
    local_time TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_water_date ON water_entries(local_date);

-- Кэш ответов модели (оценки неизвестных продуктов): один и тот же продукт не считаем дважды
CREATE TABLE llm_cache (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- Журнал выгрузок в Google Таблицу (SPEC 8, 9): видно, когда была последняя удачная
CREATE TABLE sync_log (
    id      INTEGER PRIMARY KEY,
    at      TEXT NOT NULL,
    ok      INTEGER NOT NULL,
    rows    INTEGER NOT NULL,
    error   TEXT
);
