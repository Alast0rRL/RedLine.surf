-- Идемпотентность оффлайн-записей: ответы по request_id живут 30 дней и переживают перезапуск
CREATE TABLE redline_requests (
  request_id TEXT PRIMARY KEY,
  response TEXT NOT NULL,               -- JSON-ответ успешной записи
  created_at TEXT NOT NULL              -- UTC ISO (mari.timeutil.to_iso)
);
