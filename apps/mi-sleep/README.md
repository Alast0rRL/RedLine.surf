# mi-sleep — сон из облака Xiaomi

Раз в час берёт сон из Mi Fitness (библиотека `mifit`, неофициальная) и отдаёт RedHead на `POST /health`.
Телефон и Health Connect не участвуют: хватает того, что Mi Fitness синхронизировал часы со своим облаком.

- Дома: `/opt/mi-sleep`, токен RedHead — `/etc/redhead/mi-sleep.env` (только `DELIVERY_TOKEN`).
- Ключ Xiaomi — том `mi-sleep_state`. Он подходит ко **всему аккаунту**: в бэкапы и git не класть.
- Вход (если в журнале «нужен новый вход»): `docker compose run --rm mi-sleep python mi_sleep.py login`.
- Догрузить прошлое: `docker compose run --rm mi-sleep python mi_sleep.py sync 50`.
- Отключить: `docker compose down -v`, затем сменить пароль Xiaomi, чтобы ключ перестал действовать.
