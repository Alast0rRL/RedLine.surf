FROM node:24-alpine
WORKDIR /app
COPY apps/home-link/ /app/
COPY packages/redline-ui/src/ /app/ui/
ENV UI_DIR=/app/ui
USER node
EXPOSE 8792 8793
CMD ["node", "server.mjs"]
