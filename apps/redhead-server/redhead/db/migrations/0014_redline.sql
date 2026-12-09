-- Лента раздела «Мари» в Redline (SPEC 0.36): входящие от владельца и ответы/уведомления Мари
CREATE TABLE redline_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,                 -- UTC ISO (mari.timeutil.to_iso)
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  kind TEXT NOT NULL,                       -- text | reply | reminder | vahta | monitor | plan
  text TEXT NOT NULL
);
-- Устройства для push из Мари: те же app_id/pushkey/data, что клиент Redline отдаёт в setPusher
CREATE TABLE redline_devices (
  pushkey TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  data TEXT NOT NULL,                       -- JSON
  updated_at TEXT NOT NULL
);
