/**
 * tests/e2e/pw.ts — минимальный expect-обёртка для playwright-core + vitest.
 *
 * playwright-core (в офлайн-кэше) не экспортирует `expect` из @playwright/test,
 * поэтому locator-мэтчеры (toBeVisible/toContainText/toHaveCount/...)
 * реализованы как поллинг по Locator-методам (count/innerText/getAttribute/
 * isVisible) + таймаут. Примитивные значения делегируются vitest.expect.
 */
import { expect as vitestExpect } from "vitest";
import type { Locator } from "playwright-core";

export interface ExpectOpts {
  timeout?: number;
}

const DEFAULT_TIMEOUT = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Поллинг условия до таймаута (retry на ошибках DOM-методов). */
async function until(cond: () => Promise<boolean>, what: string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await cond()) return;
    } catch {
      /* ретрай */
    }
    if (Date.now() > deadline) throw new Error(`expect timeout: ${what}`);
    await sleep(150);
  }
}

function asLocator(target: unknown): Locator {
  if (typeof (target as Locator)?.count === "function") return target as Locator;
  throw new Error("expected a Locator");
}

/** Текст, видимый в каком-либо из совпадений Locator'а. */
async function anyContains(loc: Locator, text: string): Promise<boolean> {
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if ((await el.innerText()).includes(text)) return true;
  }
  return false;
}

/** Текст всех совпадений (для not.toContainText — ни в одном нет). */
async function noneContains(loc: Locator, text: string): Promise<boolean> {
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    if ((await loc.nth(i).innerText()).includes(text)) return false;
  }
  return true;
}

export class PWExpectation {
  constructor(readonly target: unknown) {}

  get not(): PWNegation {
    return new PWNegation(this.target);
  }

  async toBeVisible(o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(
      async () => (await l.count()) > 0 && (await l.first().isVisible()),
      `visible ${String(l)}`,
      o.timeout ?? DEFAULT_TIMEOUT,
    );
  }

  async toContainText(text: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(() => anyContains(l, text), `contains "${text}" in ${String(l)}`, o.timeout ?? DEFAULT_TIMEOUT);
  }

  async toHaveText(text: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(
      async () => (await l.count()) > 0 && (await l.first().innerText()).trim() === text,
      `text "${text}" ${String(l)}`,
      o.timeout ?? DEFAULT_TIMEOUT,
    );
  }

  async toHaveCount(n: number, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(async () => (await l.count()) === n, `count ${n} ${String(l)}`, o.timeout ?? DEFAULT_TIMEOUT);
  }

  async toHaveCountAtLeast(n: number, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(async () => (await l.count()) >= n, `count >= ${n} ${String(l)}`, o.timeout ?? DEFAULT_TIMEOUT);
  }

  async toHaveAttribute(name: string, value?: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(
      async () => {
        if ((await l.count()) === 0) return false;
        const v = await l.first().getAttribute(name);
        return value === undefined ? v !== null : v === value;
      },
      `attr ${name} ${value ?? ""} ${String(l)}`,
      o.timeout ?? DEFAULT_TIMEOUT,
    );
  }

  async toHaveValue(value: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(async () => (await l.first().inputValue()) === value, `value "${value}" ${String(l)}`, o.timeout ?? DEFAULT_TIMEOUT);
  }

  // Примитивы — делегируем vitest.
  toBe(expected: unknown): void {
    vitestExpect(this.target).toBe(expected);
  }
  toBeTruthy(): void {
    vitestExpect(this.target).toBeTruthy();
  }
  toBeFalsy(): void {
    vitestExpect(this.target).toBeFalsy();
  }
  toEqual(expected: unknown): void {
    vitestExpect(this.target).toEqual(expected);
  }
  toBeGreaterThan(n: number): void {
    vitestExpect(this.target as number).toBeGreaterThan(n);
  }
  toBeGreaterThanOrEqual(n: number): void {
    vitestExpect(this.target as number).toBeGreaterThanOrEqual(n);
  }
}

export class PWNegation {
  constructor(private readonly target: unknown) {}

  async toContainText(text: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(() => noneContains(l, text), `not contains "${text}" in ${String(l)}`, o.timeout ?? DEFAULT_TIMEOUT);
  }

  async toHaveAttribute(name: string, value?: string, o: ExpectOpts = {}): Promise<void> {
    const l = asLocator(this.target);
    await until(
      async () => {
        if ((await l.count()) === 0) return false;
        const v = await l.first().getAttribute(name);
        return value === undefined ? v === null : v !== value;
      },
      `not attr ${name} ${value ?? ""} ${String(l)}`,
      o.timeout ?? DEFAULT_TIMEOUT,
    );
  }

  toBe(expected: unknown): void {
    vitestExpect(this.target).not.toBe(expected);
  }
}

/** expect() для e2e: Locator-мэтчеры асинхронные (await), примитивы — синхронные. */
export function expect(target: unknown): PWExpectation {
  return new PWExpectation(target);
}
