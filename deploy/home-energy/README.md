# Потребление хоума в Redline Home

Розетка сервера мощность не сообщает, поэтому `redline-energy.py` считает оценку: процессор по Intel RAPL, видеокарта
по nvidia-smi, остальное — постоянная прикидка, всё делится на КПД блока питания. Пишет `/var/lib/redline-stats/energy.json`
(мощность, расход за сегодня), Home показывает это на плитке сервера в «Умном доме» с пометкой «оценка».

```sh
sudo install -m 0755 redline-energy.py /usr/local/sbin/
sudo install -m 0644 redline-energy.service redline-energy.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now redline-energy.timer
```
