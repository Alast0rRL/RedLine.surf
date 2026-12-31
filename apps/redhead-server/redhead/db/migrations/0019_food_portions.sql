-- Обычные порции владельца: «гречка 300 г» сказано один раз — дальше «гречка» без веса считается как 300 г.
CREATE TABLE food_portions (
    name_norm  TEXT PRIMARY KEY,
    grams      REAL NOT NULL,
    updated_at TEXT NOT NULL
);
-- low_g/high_g — маленькая и большая порция, когда вес не назван (кнопки «меньше» и «больше», вилка калорий).
-- note — чем заменили продукт, которого нет в справочнике.
ALTER TABLE food_entries ADD COLUMN low_g REAL;
ALTER TABLE food_entries ADD COLUMN high_g REAL;
ALTER TABLE food_entries ADD COLUMN note TEXT NOT NULL DEFAULT '';
