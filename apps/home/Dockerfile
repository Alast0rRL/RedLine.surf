# Redline Home — экран home.redline.surf: статика + мониторинг (server.mjs). Контекст сборки — корень репозитория:
#   docker build -f apps/home/Dockerfile -t redline-home .
FROM node:24-alpine
# curl нужен для проверки выхода VPN через SOCKS (127.0.0.1:10808)
RUN apk add --no-cache curl
WORKDIR /app
COPY apps/home/index.html apps/home/home.css apps/home/home.js apps/home/hls.light.min.js apps/home/server.mjs /app/
COPY apps/home/icons/ /app/icons/
COPY apps/home/lite/ /app/lite/
COPY packages/redline-ui/src/ /app/ui/
ENV STATIC_DIR=/app UI_DIR=/app/ui HOST=127.0.0.1 PORT=3010 STATE_FILE=/data/home-state.json
USER node
CMD ["node", "server.mjs"]
