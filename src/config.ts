/**
 * src/config.ts — ENV → типизированный конфиг (tech spec §7).
 * Все переменные и дефолты — из таблицы §7; LLM-профили агента
 * (agents.settings) переопределяют ENV в рантайме (ADR-007).
 */
import "dotenv/config";

export interface LlmProfileConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface AppConfig {
  nodeEnv: string;
  databaseUrl: string;
  appPort: number;
  logLevel: string;

  // bootstrap-пользователь (tech spec §6)
  userName: string;
  userEmail: string;
  userTimezone: string;
  userLocale: string;

  // обязательные секреты
  personalToken: string;
  cryptoKey: string; // 32B hex (AES-256-GCM)
  telegramBotToken: string;
  /** База Bot API (тесты: локальный эмьюлейтор); prod — api.telegram.org. */
  telegramBaseUrl: string;

  llmExtraction: LlmProfileConfig;
  llmGeneration: LlmProfileConfig;

  fileStoragePath: string;
  /** F3-3: максимум файла материала (default 20 МБ); превышение -> 413. */
  materialMaxFileBytes: number;
  workerDispatchSeconds: number;
  monitorCronMinutes: number;
  reconcileWindowWeeks: number;
  digestAlertTime: string;
  silentSourceIntervals: number;
  /**
   * F2-6: максимум символов raw-содержимого перед входом в LLM (профиль
   * extraction). Превышение — обрезка + маркер (prepareRawText).
   * Пер-источное override: parser_config.max_raw_chars.
   */
  extractionMaxRawChars: number;
  /** Служебный токен /v1/internal/* (пусто → randomUUID на старте, F2-1). */
  internalToken: string;
}

function intFromEnv(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`config: ${key} must be integer, got ${raw}`);
  return n;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (v === undefined || v === "") throw new Error(`config: missing required env ${key}`);
  return v;
}

function llmProfile(env: NodeJS.ProcessEnv, prefix: string, defMaxTokens: number, defTimeoutMs: number): LlmProfileConfig {
  const sharedBase = env[`LLM_EXTRACTION_BASE_URL`];
  const sharedKey = env[`LLM_EXTRACTION_API_KEY`];
  const sharedModel = env[`LLM_EXTRACTION_MODEL`];
  return {
    baseUrl: env[`${prefix}_BASE_URL`] ?? sharedBase ?? "http://ollama:11434/v1",
    apiKey: env[`${prefix}_API_KEY`] ?? sharedKey ?? "ollama",
    model: env[`${prefix}_MODEL`] ?? sharedModel ?? "llama3.1:8b",
    maxTokens: intFromEnv(env, `${prefix}_MAX_TOKENS`, defMaxTokens),
    timeoutMs: intFromEnv(env, `${prefix}_TIMEOUT_MS`, defTimeoutMs),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cryptoKey = required(env, "CRYPTO_KEY");
  if (!/^[0-9a-fA-F]{64}$/.test(cryptoKey)) {
    throw new Error("config: CRYPTO_KEY must be 32 bytes hex (64 hex chars)");
  }
  return {
    nodeEnv: env.NODE_ENV ?? "development",
    databaseUrl: env.DATABASE_URL ?? "postgres://study:study@localhost:5432/study",
    appPort: intFromEnv(env, "APP_PORT", 8080),
    logLevel: env.LOG_LEVEL ?? "info",

    userName: env.USER_NAME ?? "Student",
    userEmail: env.USER_EMAIL ?? "",
    userTimezone: env.USER_TIMEZONE ?? "Europe/Moscow",
    userLocale: env.USER_LOCALE ?? "ru",

    personalToken: required(env, "PERSONAL_TOKEN"),
    cryptoKey,
    telegramBotToken: required(env, "TELEGRAM_BOT_TOKEN"),
    telegramBaseUrl: env.TELEGRAM_API_BASE_URL ?? "https://api.telegram.org",

    llmExtraction: llmProfile(env, "LLM_EXTRACTION", 4096, 120_000),
    llmGeneration: llmProfile(env, "LLM_GENERATION", 2048, 60_000),

    fileStoragePath: env.FILE_STORAGE_PATH ?? "/data/files",
    materialMaxFileBytes: intFromEnv(env, "MATERIAL_MAX_FILE_BYTES", 20 * 1024 * 1024),
    workerDispatchSeconds: intFromEnv(env, "WORKER_DISPATCH_SECONDS", 30),
    monitorCronMinutes: intFromEnv(env, "MONITOR_CRON_MINUTES", 5),
    reconcileWindowWeeks: intFromEnv(env, "RECONCILE_WINDOW_WEEKS", 8),
    digestAlertTime: env.DIGEST_ALERT_TIME ?? "09:00",
    silentSourceIntervals: intFromEnv(env, "SILENT_SOURCE_INTERVALS", 3),
    extractionMaxRawChars: intFromEnv(env, "EXTRACTION_MAX_RAW_CHARS", 60_000),
    internalToken: env.INTERNAL_TOKEN ?? "",
  };
}
