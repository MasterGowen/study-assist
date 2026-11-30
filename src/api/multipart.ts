/**
 * src/api/multipart.ts — F3-2: минимальный парсер multipart/form-data
 * (офлайн-стек: без внешних зависимостей; только то, что нужно
 * POST /v1/materials — поля + файлы).
 *
 * readMultipartBody читает тело целиком (лимит maxBytes) и возвращает
 * поля (строки) и файлы (Buffer + filename + content-type).
 */
import type { IncomingMessage } from "node:http";

export interface MultipartFile {
  /** Имя поля (form-data name). */
  field: string;
  filename: string | null;
  contentType: string | null;
  data: Buffer;
}

export interface MultipartBody {
  fields: Record<string, string>;
  files: MultipartFile[];
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 МБ (файлы материалов, v1)

export class MultipartError extends Error {
  constructor(
    message: string,
    /** HTTP-статус: 400 — валидация, 413 — превышение лимита (F3-3). */
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = "MultipartError";
  }
}

/** Граница из content-type: multipart/form-data; boundary=... */
export function boundaryFrom(contentType: string | undefined): string | null {
  const m = contentType?.match(/boundary="?([^";]+)"?/i);
  return m ? m[1]! : null;
}

/**
 * Разбирает multipart-тело. Формат (RFC 7578): части разделены
 * `--boundary`, у каждой — заголовки (Content-Disposition, Content-Type)
 * и тело после пустой строки.
 */
export function parseMultipart(buffer: Buffer, boundary: string): MultipartBody {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let start = buffer.indexOf(delimiter);
  while (start !== -1) {
    const next = buffer.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    // между `--boundary` и следующим `--boundary`: \r\n + заголовки + \r\n\r\n + тело + \r\n
    let part = buffer.subarray(start + delimiter.length, next);
    // отбросим завершающий \r\n перед делятелем
    if (part.length >= 2 && part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
      part = part.subarray(0, part.length - 2);
    }
    if (part.length > 0) parts.push(part);
    start = next;
  }
  const body: MultipartBody = { fields: {}, files: [] };
  for (const part of parts) {
    // первая часть начинается с \r\n после делятеля — отбрасываем
    const p = part[0] === 0x0d && part[1] === 0x0a ? part.subarray(2) : part;
    const headerEnd = p.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;
    const headersRaw = p.subarray(0, headerEnd).toString("utf8");
    const content = p.subarray(headerEnd + 4);
    const dispo = headersRaw.match(/content-disposition:\s*form-data;([\s\S]*)/i)?.[1] ?? "";
    const name = dispo.match(/name="([^"]*)"/)?.[1] ?? null;
    const filename = dispo.match(/filename="([^"]*)"/)?.[1] ?? null;
    const cType = headersRaw.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() ?? null;
    if (name === null) continue;
    if (filename !== null && filename !== "") {
      body.files.push({ field: name, filename, contentType: cType, data: Buffer.from(content) });
    } else {
      body.fields[name] = content.toString("utf8");
    }
  }
  return body;
}

/** Читает тело запроса как multipart (лимит — 413 при превышении). */
export async function readMultipartBody(
  req: IncomingMessage,
  contentType: string | undefined,
  maxBytes: number = DEFAULT_MAX_BYTES,
): Promise<MultipartBody> {
  const boundary = boundaryFrom(contentType);
  if (!boundary) throw new MultipartError("multipart: no boundary");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new MultipartError("multipart: body too large", 413);
    chunks.push(buf);
  }
  if (chunks.length === 0) throw new MultipartError("multipart: empty body");
  return parseMultipart(Buffer.concat(chunks), boundary);
}
