/**
 * tests/integration/config.ts — фабрику AppConfig для интеграционных тестов.
 * Секреты — фиксированные тестовые (не из ENV): тесты не требуют .env.
 */
import type { AppConfig } from "../../src/config.js";
import { DATABASE_URL } from "./helpers.js";

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: "test",
    databaseUrl: DATABASE_URL,
    appPort: 0,
    logLevel: "error",
    userName: "Test Student",
    userEmail: "",
    userTimezone: "Europe/Moscow",
    userLocale: "ru",
    personalToken: "test-personal-token-0123456789abcdef",
    cryptoKey: "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f",
    telegramBotToken: "123456:TEST-LOCAL",
    telegramBaseUrl: "http://127.0.0.1:9", // по умолчанию недостижимо; тесты — мок
    llmExtraction: {
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "test",
      model: "test-model",
      maxTokens: 100,
      timeoutMs: 2000,
    },
    llmGeneration: {
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "test",
      model: "test-model",
      maxTokens: 100,
      timeoutMs: 2000,
    },
    fileStoragePath: "/tmp/opencode/study-assist-test-files",
    materialMaxFileBytes: 20 * 1024 * 1024,
    workerDispatchSeconds: 30,
    monitorCronMinutes: 5,
    reconcileWindowWeeks: 8,
    digestAlertTime: "09:00",
    silentSourceIntervals: 3,
    extractionMaxRawChars: 60_000,
    internalToken: "test-internal-token",
    ...overrides,
  };
}
