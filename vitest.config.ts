import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Интеграционные тесты — против поднятого PG (docker compose);
    // без БД падение с понятной ошибкой (ECONNREFUSED), не таймаут молчания.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
