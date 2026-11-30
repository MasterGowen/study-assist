/**
 * tests/unit/crypto.test.ts — CryptoService: AES-256-GCM, формат nonce||ct||tag.
 * Критерий F0-3: roundtrip; подделка/битый blob/чужой ключ — ошибка (не тишина).
 */
import { describe, expect, it } from "vitest";
import { CryptoService } from "../../src/core/crypto.js";

const KEY_A = "a1b2c3d4e5f60718293041526374859600112233445566778899aabbccddeeff";
const KEY_B = "ff".repeat(32);

describe("CryptoService (AES-256-GCM)", () => {
  it("roundtrip: зашифрованное ≠ исходному, расшифровывается обратно", () => {
    const svc = new CryptoService(KEY_A);
    const plain = "secret-value-секрет-123";
    const blob = svc.encrypt(plain);
    expect(blob.equals(Buffer.from(plain, "utf8"))).toBe(false);
    expect(blob.length).toBeGreaterThanOrEqual(12 + 16 + plain.length);
    expect(svc.decrypt(blob).toString("utf8")).toBe(plain);
  });

  it("формат: nonce(12) || ciphertext || tag(16) — длина = plain + 28", () => {
    const svc = new CryptoService(KEY_A);
    const blob = svc.encrypt("x");
    expect(blob.length).toBe(1 + 12 + 16);
  });

  it("каждый encrypt — новый nonce (одинаковый plaintext => разные blob'ы)", () => {
    const svc = new CryptoService(KEY_A);
    const a = svc.encrypt("same");
    const b = svc.encrypt("same");
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
  });

  it("подделка байта ciphertext -> бросает (auth tag)", () => {
    const svc = new CryptoService(KEY_A);
    const blob = Buffer.from(svc.encrypt("tamper-me"));
    blob[15] = (blob[15] ?? 0) ^ 0xff;
    expect(() => svc.decrypt(blob)).toThrow();
  });

  it("чужой ключ -> бросает", () => {
    const svcA = new CryptoService(KEY_A);
    const svcB = new CryptoService(KEY_B);
    expect(() => svcB.decrypt(svcA.encrypt("cross-key"))).toThrow();
  });

  it("слишком короткий blob -> бросает", () => {
    const svc = new CryptoService(KEY_A);
    expect(() => svc.decrypt(Buffer.alloc(10))).toThrow();
  });

  it("некорректный ключ (не 32B) -> конструктор бросает", () => {
    expect(() => new CryptoService("abcd")).toThrow();
  });
});
