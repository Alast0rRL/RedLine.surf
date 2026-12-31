# Диски хоума в мониторинге Redline Home

`redline-disks.py` (root, раз в 15 минут через `redline-disks.timer`) читает SMART (`smartctl -j -a`) и место по разделам
каждого диска и пишет `/var/lib/redline-stats/disks.json`. Home монтирует `/var/lib/redline-stats` только на чтение
и показывает карточку «Диски хоума» на вкладке «Мониторинг». Вынутый диск просто пропадает из списка.

Установка на home (один раз, нужен `smartmontools`):

```sh
sudo install -m 0755 redline-disks.py /usr/local/sbin/redline-disks.py
sudo install -m 0644 redline-disks.service redline-disks.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now redline-disks.timer && sudo systemctl start redline-disks.service
```
