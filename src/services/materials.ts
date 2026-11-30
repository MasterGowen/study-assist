/**
 * src/services/materials.ts — §3.1 MaterialService (F3-2, ADR-013).
 *
 * CRUD materials + файлы: upload -> storage_path = 'local://<rel path>'
 * на томе FILE_STORAGE_PATH (структура `<userId>/<materialId><ext>`),
 * download — по storage_path. text_content — для заметок/сырого текста.
 * F3-3 (чаники/извлечение) расширит сервис; контракт v1 — §5.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { withTx } from "../db/pool.js";
import {
  deleteMaterial,
  getMaterialById,
  insertMaterial,
  listMaterials,
  updateMaterial,
  type MaterialFilter,
  type MaterialRow,
} from "../db/materials.js";
import { ApiError } from "../api/http.js";
import { logAgentAction } from "../db/audit.js";
import { getActiveAgentByUserId } from "../db/agents.js";

export const MATERIAL_KINDS = ["note", "pdf", "link", "video", "slide"] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number];

export interface MaterialFileInput {
  filename: string;
  data: Buffer;
  contentType?: string | null;
}

export interface CreateMaterialInput {
  title: string;
  kind: MaterialKind | string;
  course_id?: string | null;
  tags?: string[];
  url?: string | null;
  text_content?: string | null;
  file?: MaterialFileInput;
}

export interface UpdateMaterialInput {
  title?: string;
  kind?: string;
  course_id?: string | null;
  tags?: string[];
}

/** local://<rel path> -> abs (в пределах корня хранилища, без traversal). */
export function storagePathToAbs(root: string, storagePath: string): string {
  const prefix = "local://";
  if (!storagePath.startsWith(prefix)) throw ApiError.notFound(`storage_path: unsupported scheme ${storagePath}`);
  const rel = storagePath.slice(prefix.length);
  if (rel.startsWith("/") || rel.includes("..")) throw ApiError.notFound("storage_path: bad relative path");
  const abs = normalize(join(root, rel));
  if (!abs.startsWith(root + sep)) throw ApiError.notFound("storage_path: outside storage root");
  return abs;
}

export class MaterialService {
  constructor(private readonly storageRoot: string) {}

  async list(userId: string, filter: MaterialFilter = {}): Promise<MaterialRow[]> {
    return listMaterials(userId, filter);
  }

  async get(userId: string, id: string): Promise<MaterialRow> {
    const m = await getMaterialById(undefined, userId, id);
    if (!m) throw ApiError.notFound("material not found");
    return m;
  }

  /**
   * Создание. Файл пишется на диск ДО вставки строки (id известен заранее);
   * сбой транзакции — файл убирается. kind 'link' — url обязателен;
   * 'note' — text_content; остальные — файл или text_content/url.
   */
  async create(userId: string, input: CreateMaterialInput): Promise<MaterialRow> {
    const title = input.title?.trim();
    if (!title) throw ApiError.validation("title: non-empty string");
    const kind = input.kind;
    if (!(MATERIAL_KINDS as readonly string[]).includes(kind)) {
      throw ApiError.validation(`kind: one of ${MATERIAL_KINDS.join(", ")}`);
    }
    if (kind === "link" && !input.url) throw ApiError.validation("kind 'link' requires url");

    const id = randomUUID();
    let storagePath: string | null = null;
    let absPath: string | null = null;
    if (input.file) {
      const file = input.file;
      if (file.data.length === 0) throw ApiError.validation("file: empty");
      const ext = normalizeExt(extname(file.filename ?? ""));
      const rel = `${userId}/${id}${ext}`;
      storagePath = `local://${rel}`;
      absPath = join(this.storageRoot, rel);
      mkdirSync(join(this.storageRoot, userId), { recursive: true });
      writeFileSync(absPath, file.data);
    }

    let material: MaterialRow;
    try {
      material = await withTx(async (client) =>
        insertMaterial(client, userId, {
          course_id: input.course_id ?? null,
          title,
          kind,
          url: input.url ?? null,
          storage_path: storagePath,
          text_content: input.text_content ?? null,
          tags: input.tags ?? [],
        }),
      );
    } catch (err) {
      if (absPath) rmSync(absPath, { force: true });
      throw err;
    }
    // audit (best-effort) — вне транзакции
    void this.audit(userId, "material_created", material.id, { title, kind });
    return material;
  }

  async update(userId: string, id: string, input: UpdateMaterialInput): Promise<MaterialRow> {
    const m = await getMaterialById(undefined, userId, id);
    if (!m) throw ApiError.notFound("material not found");
    if (input.kind !== undefined && !(MATERIAL_KINDS as readonly string[]).includes(input.kind)) {
      throw ApiError.validation(`kind: one of ${MATERIAL_KINDS.join(", ")}`);
    }
    if (input.title !== undefined && !input.title.trim()) throw ApiError.validation("title: non-empty string");
    const updated = await updateMaterial(undefined, userId, id, input);
    if (!updated) throw ApiError.notFound("material not found");
    return updated;
  }

  async delete(userId: string, id: string): Promise<void> {
    const m = await getMaterialById(undefined, userId, id);
    if (!m) throw ApiError.notFound("material not found");
    const deleted = await deleteMaterial(undefined, userId, id);
    if (!deleted) throw ApiError.notFound("material not found");
    // файл — best-effort (строка уже удалена; осколок на томе не ломает API)
    if (m.storage_path) {
      try {
        rmSync(storagePathToAbs(this.storageRoot, m.storage_path), { force: true });
      } catch {
        /* best-effort */
      }
    }
    void this.audit(userId, "material_deleted", id, { title: m.title, kind: m.kind });
  }

  /** Download: строка + файл (404 — нет материала/файла на томе). */
  async getFile(userId: string, id: string): Promise<{ material: MaterialRow; data: Buffer; filename: string; contentType: string }> {
    const m = await this.get(userId, id);
    if (!m.storage_path) throw ApiError.notFound("material has no file");
    const abs = storagePathToAbs(this.storageRoot, m.storage_path);
    if (!existsSync(abs)) throw ApiError.notFound("material file not found on storage");
    return {
      material: m,
      data: readFileSync(abs),
      filename: m.title,
      contentType: contentTypeFor(abs),
    };
  }

  private async audit(userId: string, action: string, id: string, payload: Record<string, unknown>): Promise<void> {
    const agent = await getActiveAgentByUserId(userId);
    if (!agent) return;
    await logAgentAction({ agentId: agent.id, action, entity: { type: "material", id }, payload });
  }
}

function normalizeExt(ext: string): string {
  const clean = ext.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  if (!clean) return ".bin";
  return `.${clean.slice(0, 8)}`;
}

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".zip": "application/zip",
};

function contentTypeFor(abs: string): string {
  return MIME_BY_EXT[extname(abs).toLowerCase()] ?? "application/octet-stream";
}
