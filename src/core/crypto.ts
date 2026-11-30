/**
 * src/core/crypto.ts — CryptoService (tech spec §3.2, F0-3).
 *
 * AES-256-GCM для `source_credentials.secret_enc` / `cookie_blob`:
 *   формат записи (bytea) = nonce(12 байт) || ciphertext || tag(16 байт);
 *   ключ — CRYPTO_KEY (32 байта, hex из ENV, валидируется в config.ts).
 *
 * Принципы: секреты в открытом виде только в оперативной памяти
 * (принцип 7 tech spec) — в БД/логах/API/payload открытого секрета нет.
 */
import { createCipheriv, createDecipheriv, randomBytes, type CipherGCM, type DecipherGCM } from "node:crypto";

const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export class CryptoService {
  private readonly key: Buffer;

  constructor(keyHex: string) {
    const key = Buffer.from(keyHex, "hex");
    if (key.length !== KEY_LEN) {
      throw new Error(`crypto: key must be ${KEY_LEN} bytes, got ${key.length}`);
    }
    this.key = key;
  }

  /** encrypt: plaintext -> nonce || ciphertext || tag */
  encrypt(plain: string | Buffer): Buffer {
    const data = Buffer.isBuffer(plain) ? plain : Buffer.from(plain, "utf8");
    const nonce = randomBytes(NONCE_LEN);
    const cipher: CipherGCM = createCipheriv("aes-256-gcm", this.key, nonce, { authTagLength: TAG_LEN });
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, ciphertext, tag]);
  }

  /** decrypt: nonce || ciphertext || tag -> plaintext. Бросает при подделке/битом ключе. */
  decrypt(blob: Buffer): Buffer {
    if (blob.length < NONCE_LEN + TAG_LEN) {
      throw new Error("crypto: blob too short");
    }
    const nonce = blob.subarray(0, NONCE_LEN);
    const tag = blob.subarray(blob.length - TAG_LEN);
    const ciphertext = blob.subarray(NONCE_LEN, blob.length - TAG_LEN);
    const decipher: DecipherGCM = createDecipheriv("aes-256-gcm", this.key, nonce, { authTagLength: TAG_LEN });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  encryptText(plain: string): Buffer {
    return this.encrypt(plain);
  }

  decryptText(blob: Buffer): string {
    return this.decrypt(blob).toString("utf8");
  }
}
