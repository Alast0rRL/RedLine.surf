# ufanet-cam

Небольшой локальный сервис для камер подъезда Уфанет. Логинится в Уфанет один раз, хранит только токены (пароль не сохраняется) и отдаёт простой локальный HTTP API для домашней панели.

## Что делает

- Входит в `https://dom.ufanet.ru/` по договору и паролю.
- Сохраняет только `access`/`refresh` токены в локальный state-файл.
- Обновляет access-токен по refresh-токену (refresh при этом ротируется).
- Отдаёт список камер и ссылки на потоки.
- Проксирует снимок камеры, чтобы токен не уходил в браузер.

## Установка на домашний сервер

```bash
sudo mkdir -p /opt/ufanet-cam
sudo cp -r apps/ufanet-cam/* /opt/ufanet-cam/
sudo useradd --system --home /var/lib/ufanet-cam --shell /usr/sbin/nologin ufanet-cam || true
sudo install -d -o ufanet-cam -g ufanet-cam /var/lib/ufanet-cam
sudo cp /opt/ufanet-cam/ufanet-cam.service /etc/systemd/system/ufanet-cam.service
sudo systemctl daemon-reload
```

Первый вход выполняет пользователь вручную (пароль вводится в консоль, никуда не сохраняется):

```bash
cd /opt/ufanet-cam && sudo -u ufanet-cam UFANET_CAM_STATE=/var/lib/ufanet-cam/tokens.json python3 -m ufanet_cam login
```

Войти можно и с телефона: в карточке «Камера · Подъезд» Redline Home (за Redline ID) при статусе «нужен вход» показывается форма договора и пароля.

Запуск сервиса:

```bash
sudo systemctl enable --now ufanet-cam
sudo systemctl status ufanet-cam
```

## API

Сервис по умолчанию слушает `127.0.0.1:8790`.

| Метод | Путь | Ответ |
|---|---|---|
| GET | `/health` | `{"ok": true, "logged_in": bool}` |
| GET | `/cameras` | `[{"id","title","address"}]` (без токенов/URL) |
| GET | `/cameras/<id>/stream` | `{"id","title","hls","mse","rtsp","expires_at"}` |
| GET | `/cameras/<id>/snapshot.jpg` | JPEG-снимок (проксируется) |
| POST | `/login` | JSON `{"contract","password"}`, заголовки `X-Home: 1` и `application/json` (только от бэкенда Home) → `{"ok": true}`; ошибка входа — `401`. Пароль не сохраняется и не логируется |

Ошибки: неизвестная камера — `404 {"error":"unknown camera"}`; нет валидного входа — `503 {"error":"not logged in"}`; ошибка Ufanet/сети — `502`.

## Важно

- Пароль не хранится и не логируется. Сохраняются только токены.
- State-файл по умолчанию: `/var/lib/ufanet-cam/tokens.json` (можно переопределить `UFANET_CAM_STATE`).
- Если refresh-токен протух/отозван, сервис вернёт `not logged in` — нужно снова выполнить `login`.

## Как использовать в домашней панели

- Основной вариант: воспроизводить `hls` через `hls.js` (`/cameras/<id>/stream` → поле `hls`).
- Ссылка `hls` собрана по шаблону Flussonic (`/<id>/index.m3u8`) и **не проверена на живой камере**; RTSP и MSE (`mse_ld`) — как в ucams_home_assistant. Если HLS не играет, берите `mse` или снимок.
- Браузер до `127.0.0.1:8790` сам не дойдёт: Home ходит через свой бэкенд или маршрут Caddy (подключение делает ветка «Редизайн Redline Home»).
- Простой fallback: `<img>` на `/cameras/<id>/snapshot.jpg`, обновлять раз в несколько секунд.

## Благодарности

Подход к API подсмотрен в [sdm-kz/ucams_home_assistant](https://github.com/sdm-kz/ucams_home_assistant) (MIT).

## Дверь подъезда

`POST /door/open` (заголовок `X-Home: 1`, JSON) открывает домофон, если на аккаунте ровно один доступный.
Redline Home вызывает его через `POST /api/camera/door`: только пользователь `admin`, кнопка требует два нажатия.
