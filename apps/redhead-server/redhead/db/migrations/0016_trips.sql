-- Поездки: билеты РЖД и авиа (PDF) и добавленные вручную
CREATE TABLE trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('train','flight')),
  number TEXT NOT NULL DEFAULT '',
  carriage TEXT NOT NULL DEFAULT '',
  seat TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  to_name TEXT NOT NULL DEFAULT '',
  depart_at TEXT NOT NULL,               -- ISO со смещением, по расписанию (без задержки)
  arrive_at TEXT,                        -- то же или NULL
  delay_min INTEGER NOT NULL DEFAULT 0,
  ticket TEXT,                           -- имя PDF в папке tickets или NULL
  created_at TEXT NOT NULL,              -- UTC ISO
  sent TEXT NOT NULL DEFAULT ''          -- коды уже отправленных напоминаний через запятую
);
