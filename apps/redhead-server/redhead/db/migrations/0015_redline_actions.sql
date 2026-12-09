-- Кнопки и картинки в ленте Redline (этап 2): действие на кнопку и имя файла в media.
ALTER TABLE redline_messages ADD COLUMN actions TEXT;  -- JSON: [{"label": "...", "action": "..."}] | NULL
ALTER TABLE redline_messages ADD COLUMN image TEXT;    -- имя файла в media | NULL
