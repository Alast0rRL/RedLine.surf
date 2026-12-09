#!/usr/bin/env bash
# Перенос RedHead с Мари (Telegram-бот, /opt/mari) на сервис redhead в compose Redline.
# Запуск на домашнем сервере от root:  bash /opt/redline/deploy/redhead/migrate-from-mari.sh <шаг>
#   prepare  — /etc/redhead (настройки без Telegram), служба redhead-opencode (не запущена); Мари работает
#   cutover  — остановить Мари, перенести данные в том redhead-data, запустить redhead и redhead-opencode
#   rollback — остановить redhead, вернуть Мари (данные Мари не трогались)
# Значения секретов скрипт не печатает.
set -euo pipefail
cd "$(dirname "$0")/.."   # /opt/redline/deploy
UID_RH=10001
VOLUME=redline-chat_redhead-data

prepare() {
  install -d -m 750 -o root -g "$UID_RH" /etc/redhead
  # Настройки: всё из mari.env, кроме Telegram; пути — внутри контейнера; OWNER_CHAT_ID — chat_id
  # владельца в данных Мари (первый из ALLOWED_USER_IDS), чтобы еда писалась на того же человека.
  python3 - /etc/mari/mari.env /etc/redhead/redhead.env <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
drop = {"BOT_TOKEN", "ALLOWED_USER_IDS", "TELEGRAM_API_BASE", "TELEGRAM_API_LOCAL", "TELEGRAM_LOCAL_DIR",
        "MAX_DOWNLOAD_MB", "DATA_DIR", "BACKUP_DIR", "GOOGLE_SA_KEY_PATH", "GOOGLE_TASKS_TOKEN_PATH",
        "API_HOST", "API_PORT", "OWNER_CHAT_ID"}
out, owner = [], None
for line in open(src, encoding="utf-8"):
    key = line.split("=", 1)[0].strip()
    if key == "ALLOWED_USER_IDS":
        owner = line.split("=", 1)[1].strip().strip('"').split(",")[0].strip()
    if key in drop:
        continue
    out.append(line.rstrip("\n"))
out += ["", "# RedHead в контейнере (deploy/redhead/migrate-from-mari.sh)",
        "DATA_DIR=/data", "BACKUP_DIR=/data/backups", "API_HOST=127.0.0.1", "API_PORT=8765",
        "GOOGLE_SA_KEY_PATH=/data/secrets/google-sa.json", "GOOGLE_TASKS_TOKEN_PATH=/data/secrets/tasks_token.json"]
if owner:
    out.append(f"OWNER_CHAT_ID={owner}")
open(dst, "w", encoding="utf-8").write("\n".join(out) + "\n")
print("redhead.env: ключей", sum(1 for l in out if "=" in l and not l.startswith("#")), "владелец:", "да" if owner else "нет")
PY
  # Номер владельца надёжнее взять из самих данных: в еде Мари ровно один chat_id
  if ! grep -q '^OWNER_CHAT_ID=[0-9]' /etc/redhead/redhead.env; then
    owner=$(sqlite3 -readonly /var/lib/mari/mari.db "select distinct chat_id from food_meals" | head -1)
    sed -i '/^OWNER_CHAT_ID=/d' /etc/redhead/redhead.env
    [ -n "$owner" ] && echo "OWNER_CHAT_ID=$owner" >> /etc/redhead/redhead.env
  fi
  chown root:"$UID_RH" /etc/redhead/redhead.env && chmod 640 /etc/redhead/redhead.env
  install -m 600 -o root -g root /etc/mari/opencode.env /etc/redhead/opencode.env
  # OpenCode: своя копия бинарника, пользователя и данных (вход в модель лежит в data)
  install -m 755 /usr/local/bin/mari-opencode /usr/local/bin/redhead-opencode
  id redhead-opencode >/dev/null 2>&1 || useradd --system --home-dir /var/lib/redhead-opencode --shell /usr/sbin/nologin redhead-opencode
  if [ ! -d /var/lib/redhead-opencode ]; then
    cp -a /var/lib/mari-opencode /var/lib/redhead-opencode
    chown -R redhead-opencode:redhead-opencode /var/lib/redhead-opencode
  fi
  install -m 644 redhead/redhead-opencode.service /etc/systemd/system/redhead-opencode.service
  systemctl daemon-reload
  docker compose build redhead
  echo "prepare: готово, Мари не тронута"
}

cutover() {
  stamp=$(date +%Y-%m-%d-%H%M)
  systemctl stop mari
  # резервная копия данных Мари перед переносом
  install -d -m 700 /root/backups
  tar -czf "/root/backups/mari-data-$stamp.tgz" --exclude=mari/tg-bot-api --exclude=mari/tg-bot-api-tmp -C /var/lib mari
  docker volume create "$VOLUME" >/dev/null
  docker run --rm -v "$VOLUME":/data -v /var/lib/mari:/src:ro -v /etc/mari:/srcetc:ro alpine:3.20 sh -euc '
    cp /src/mari.db /data/redhead.db
    [ -s /src/mari.db-wal ] && cp /src/mari.db-wal /data/redhead.db-wal || true
    cp -a /src/media /data/ 2>/dev/null || true
    [ -f /src/monitor.json ] && cp /src/monitor.json /data/ || true
    mkdir -p /data/secrets /data/backups
    cp /srcetc/google-sa.json /srcetc/tasks_token.json /data/secrets/
    chown -R 10001:10001 /data && chmod 700 /data/secrets'
  systemctl stop mari-opencode
  systemctl enable --now redhead-opencode
  docker compose up -d redhead
  # Мари и её службы не стартуют после перезагрузки (файлы и данные на месте — откат возможен)
  systemctl disable mari mari-opencode
  systemctl disable --now telegram-bot-api 2>/dev/null || true
  echo "cutover: готово (бэкап /root/backups/mari-data-$stamp.tgz)"
}

rollback() {
  docker compose stop redhead
  systemctl disable --now redhead-opencode
  systemctl enable --now mari-opencode telegram-bot-api mari 2>/dev/null || systemctl enable --now mari-opencode mari
  echo "rollback: Мари снова работает (данные Мари с момента cutover не менялись)"
}

case "${1:-}" in
  prepare) prepare ;;
  cutover) cutover ;;
  rollback) rollback ;;
  *) echo "использование: $0 prepare|cutover|rollback" >&2; exit 2 ;;
esac
