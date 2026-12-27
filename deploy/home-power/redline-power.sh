#!/bin/sh
# Выключение домашнего сервера по кнопке в Redline Home.
# Home (контейнер redline-home) умеет только одно: создать файл-запрос в /var/lib/redline-power.
# Этот скрипт запускает systemd (redline-power.path), проверяет, что запрос свежий, и штатно выключает машину.
set -eu
REQ=/var/lib/redline-power/shutdown
[ -f "$REQ" ] || exit 0
age=$(( $(date +%s) - $(stat -c %Y "$REQ") ))
rm -f "$REQ"
if [ "$age" -gt 120 ]; then
  logger -t redline-power "старый запрос на выключение ($age с) — пропускаю"
  exit 0
fi
logger -t redline-power "выключение по кнопке в Redline Home"
systemctl poweroff
