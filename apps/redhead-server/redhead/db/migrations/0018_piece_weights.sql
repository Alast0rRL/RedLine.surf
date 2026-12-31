-- Вес штуки из старой базы (v1) противоречил её же калориям за штуку: онигири 160 г × 180 ккал = 288, а там 200;
-- печенье 135 вместо 50. Исправляем только нетронутые значения: вес, который задал владелец, не меняем.
UPDATE foods SET piece_g = 110 WHERE name_norm = 'онигири' AND piece_g = 160 AND source = 'v1';
UPDATE foods SET piece_g = 11 WHERE name_norm = 'печенье' AND piece_g = 30 AND source = 'v1';
UPDATE foods SET piece_g = 25 WHERE name_norm = 'ролл' AND piece_g = 40 AND source = 'v1';
UPDATE foods SET piece_g = 30 WHERE name_norm = 'суши сет' AND piece_g = 50 AND source = 'v1';
