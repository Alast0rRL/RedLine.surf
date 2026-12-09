-- Миграция 0010: сырые данные часов из Health Connect (приложение HC Webhook → POST /health).
-- Приложение присылает только новое с прошлой синхронизации, а показатели дня (шаги, минуты кардио)
-- — это суммы по всему дню, поэтому записи копятся здесь, и день пересчитывается целиком.
-- kind: steps (value — шагов за интервал), hr (value — средний пульс за минуту, start_ts — начало минуты),
--       sleep (start_ts — засыпание, end_ts — подъём, value — секунд сна), ex (тренировка, value — секунд,
--       label — тип по Health Connect, например STRENGTH_TRAINING).
-- rec_id — id записи в Health Connect (повторная отправка и правка заменяют запись); для пульса — время минуты.
-- start_ts/end_ts — секунды Unix (UTC); день считается по поясу владельца уже при пересчёте.
CREATE TABLE hc_samples (
    kind     TEXT NOT NULL,
    rec_id   TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts   INTEGER NOT NULL,
    value    REAL NOT NULL,
    label    TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (kind, rec_id)
);
CREATE INDEX hc_samples_time ON hc_samples(kind, start_ts);
