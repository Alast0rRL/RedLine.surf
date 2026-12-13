# Контекст сборки — корень репозитория (см. deploy/docker-compose.yml)
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY apps/push-gateway/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY apps/push-gateway/server.mjs apps/push-gateway/fcm.mjs apps/push-gateway/phone.mjs apps/push-gateway/login-guard.mjs apps/push-gateway/call.mjs apps/push-gateway/call-signals.mjs apps/push-gateway/proxy.mjs apps/push-gateway/roles.mjs apps/push-gateway/roles-api.mjs apps/push-gateway/contact-guard.mjs ./
# база привязанных номеров; том push-data подхватит права этого каталога
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "server.mjs"]
