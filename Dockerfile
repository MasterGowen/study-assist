# F0-2: офлайн-сборка — базовый образ берётся из локального реестра.
# В локальном реестре нет node:22 (стек по tech spec — Node 22), поэтому
# используется node:20-alpine (совместим: ES2022, fetch, tsx/vitest/pg).
# node_modules копируется из контекста: npm install в образе невозможен (офлайн).
FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production \
    TZ=UTC

COPY package.json ./
COPY node_modules ./node_modules
COPY migrations ./migrations
COPY seeds ./seeds
COPY scripts ./scripts
COPY src ./src
COPY web ./web

# миграции + запуск единого процесса (REST + WS + воркеры)
CMD ["sh", "-c", "./node_modules/.bin/tsx scripts/migrate.ts && exec ./node_modules/.bin/tsx src/server.ts"]

EXPOSE 8080
