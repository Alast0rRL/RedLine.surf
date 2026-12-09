# Сервер RedHead (бывшая Мари без Telegram): python -m redhead run.
# Сеть хоста (см. deploy/docker-compose.yml): Caddy, push-шлюз, Matrix и OpenCode — на 127.0.0.1.
FROM python:3.13-slim

# curl — проверки мониторинга, tesseract — этикетки и чеки (food/ocr.py)
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY redhead ./redhead
RUN useradd --uid 10001 --create-home redhead && mkdir -p /data && chown redhead:redhead /data
USER redhead

# Настройки приходят переменными окружения из /etc/redhead/redhead.env (env_file в compose)
ENV PYTHONUNBUFFERED=1 MPLCONFIGDIR=/tmp/matplotlib REDHEAD_ENV_FILE=/nonexistent
CMD ["python", "-m", "redhead", "run"]
