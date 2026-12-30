# Redline ID — единый вход. Контекст сборки — корень репозитория:
#   docker build -f apps/auth/Dockerfile -t redline-auth .
# Страница входа собирается из исходников чата (общее окно components/LoginShell).
FROM node:24-alpine AS build
WORKDIR /src
RUN npm install -g pnpm@11.25.0 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/redline-ui/package.json packages/redline-ui/
COPY apps/chat/package.json apps/chat/
COPY apps/push-gateway/package.json apps/push-gateway/
RUN pnpm install --frozen-lockfile --filter @redline/chat...
COPY packages/redline-ui packages/redline-ui
COPY apps/chat apps/chat
RUN cd apps/chat && pnpm exec vite build -c vite.auth.config.ts \
 && mv dist-auth/auth.html dist-auth/index.html \
 && rm -f dist-auth/assets/*.wasm

FROM node:24-alpine
WORKDIR /app
COPY apps/auth/server.mjs apps/auth/lib.mjs apps/auth/passkey.mjs ./
COPY apps/auth/lite ./lite
COPY --from=build /src/apps/chat/dist-auth ./dist-auth
ENV NODE_ENV=production STATIC_DIR=/app/dist-auth LITE_DIR=/app/lite
USER node
EXPOSE 9092
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${PORT:-9092}/auth/api/health >/dev/null || exit 1
CMD ["node", "server.mjs"]
