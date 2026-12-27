# Кнопка «Выключить сервер» в Redline Home

Кнопка на вкладке «Мониторинг» (только `admin`) шлёт `POST /api/power/shutdown`. Сервер Home проверяет,
что это владелец (`Remote-User: admin`, от Caddy после Redline ID), заголовок `X-Home: 1` и тело
`{"confirm":"выключить"}`, и создаёт пустой файл `/var/lib/redline-power/shutdown`. Больше контейнер ничего не умеет:
команд он не запускает. Файл видит `redline-power.path` на хосте и запускает `redline-power.sh`, который
удаляет запрос и делает `systemctl poweroff` (запрос старше 2 минут пропускается). Включить обратно — кнопкой на компьютере.

Установка на home (один раз):

```sh
sudo install -d -o 1000 -g 1000 -m 0700 /var/lib/redline-power
sudo install -m 0755 redline-power.sh /usr/local/sbin/redline-power.sh
sudo install -m 0644 redline-power.path redline-power.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now redline-power.path
```

и в `/opt/stacks/redline-home/compose.yaml` том `- /var/lib/redline-power:/var/lib/redline-power`.
Проверка без выключения: `sudo systemctl stop redline-power.path`, нажать кнопку, увидеть файл, `sudo rm` его, `start` обратно.
