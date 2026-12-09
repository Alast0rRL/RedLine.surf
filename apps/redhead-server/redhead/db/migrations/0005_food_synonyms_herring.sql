-- Миграция 0005: синонимы «селедка под шубой» и «шуба» (проверка владельцем 01.11.2026:
-- «Селедка под шубой» не находилась — в базе «Сельдь»). В новой базе они приходят из
-- seed_foods.json; здесь — для уже заполненной базы. Если продукта нет, ничего не добавится.
INSERT OR IGNORE INTO food_synonyms(synonym, food_id)
    SELECT s.syn, f.id FROM foods f
    JOIN (SELECT 'шуб' AS syn UNION ALL SELECT 'сельд шуб' UNION ALL SELECT 'селедк шуб') s
    WHERE f.name = 'Салат «Сельдь под шубой» (Creative Kitchen)';
INSERT OR IGNORE INTO food_synonyms(synonym, food_id)
    SELECT 'селедк', id FROM foods WHERE name = 'Сельдь';
