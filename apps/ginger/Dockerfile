# Telegram-бот Ginger: сообщения — в очередь доставки redhead (общий том /data)
FROM python:3.13-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY ginger ./ginger
# uid тот же, что у redhead: БД и медиа общие
RUN useradd --uid 10001 --create-home ginger && mkdir -p /data && chown ginger:ginger /data
USER ginger

ENV PYTHONUNBUFFERED=1
CMD ["python", "-m", "ginger"]
