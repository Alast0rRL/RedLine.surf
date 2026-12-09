-- Миграция 0009: «рисовая каша на молоке» (проверка владельцем 07.11.2026: считалась как
-- «Рис варёный» 200 г — синоним «рис» срабатывал по первому слову, «на молоке» терялось).
-- В новой базе продукт и синонимы приходят из seed_foods.json. Здесь — для уже заполненной базы:
-- всё только при наличии стартового «Риса варёного» (в пустой базе миграция ничего не добавит
-- и не помешает загрузке стартового списка). Типичную порцию 250 г допишет apply_typical_weights.
-- Цифры на 100 г — рисовая каша на молоке 2,5 % с сахаром, без масла:
-- https://www.arise-app.com/ru/dish/Рисовая-каша-на-молоке (в других таблицах 94–157 ккал по рецепту).
INSERT OR IGNORE INTO foods(name, name_norm, kcal, p, f, c, piece_g, serving_g, samples, source,
                            created_at, updated_at)
    SELECT 'Рисовая каша на молоке', 'рисовая каша на молоке', 94, 2.9, 1.6, 17.5, NULL, NULL, 1, 'table',
           strftime('%Y-%m-%dT%H:%M:%S+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%S+00:00', 'now')
    WHERE EXISTS (SELECT 1 FROM foods WHERE name_norm = 'рис вареный');
-- Синонимы из двух частей проверяются раньше короткого «рис» (длинные — первыми)
INSERT OR IGNORE INTO food_synonyms(synonym, food_id)
    SELECT s.syn, f.id FROM foods f
    JOIN (SELECT 'рис молок' AS syn UNION ALL SELECT 'рис молочн') s
    WHERE f.name_norm = 'рисовая каша на молоке';
