/**
 * src/db/materials.ts — репозиторий материалов (F3-2, §2.1/§5, ADR-013).
 *
 * materials (ADR-013): storage_path — 'local://<relative path>' в v1;
 * структура тома — `<userId>/<materialId><ext>` (корень — FILE_STORAGE_PATH).
 * F3-3 расширит (чаники, извлечение текста) — репозиторий остаётся.
 */
import type { PoolClient } from "pg";
import { getPool } from "./pool.js";

export interface MaterialRow {
  id: string;
  user_id: string;
  course_id: string | null;
  title: string;
  kind: string; // note/pdf/link/video/slide
  url: string | null;
  storage_path: string | null; // 'local://...' | null (text_content/ссылка)
  text_content: string | null;
  tags: string[];
  created_at: Date;
}

type RawRow = Omit<MaterialRow, "tags"> & { tags: string[] | string };

function mapRow(r: RawRow): MaterialRow {
  const tags = Array.isArray(r.tags) ? r.tags : r.tags ? String(r.tags).replace(/^\{|\}$/g, "").split(",").map((t) => t.trim()).filter(Boolean) : [];
  return { ...r, tags };
}

export interface MaterialFilter {
  course_id?: string;
  kind?: string;
  /** Поиск по title/text_content/tags (ILIKE, %q%). */
  q?: string;
}

export async function listMaterials(userId: string, filter: MaterialFilter = {}): Promise<MaterialRow[]> {
  const where = ["user_id = $1"];
  const args: unknown[] = [userId];
  if (filter.course_id) {
    args.push(filter.course_id);
    where.push(`course_id = $${args.length}`);
  }
  if (filter.kind) {
    args.push(filter.kind);
    where.push(`kind = $${args.length}`);
  }
  if (filter.q) {
    args.push(`%${filter.q}%`);
    where.push(
      `(title ILIKE $${args.length} OR text_content ILIKE $${args.length} OR EXISTS (SELECT 1 FROM unnest(tags) t WHERE t ILIKE $${args.length}))`,
    );
  }
  const res = await getPool().query<RawRow>(
    `SELECT * FROM materials WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
    args,
  );
  return res.rows.map(mapRow);
}

export async function getMaterialById(client: PoolClient | undefined, userId: string, id: string): Promise<MaterialRow | null> {
  const res = await (client ?? getPool()).query<RawRow>("SELECT * FROM materials WHERE user_id = $1 AND id = $2", [userId, id]);
  return res.rows[0] ? mapRow(res.rows[0]!) : null;
}

export interface InsertMaterialInput {
  course_id: string | null;
  title: string;
  kind: string;
  url: string | null;
  storage_path: string | null;
  text_content: string | null;
  tags: string[];
}

export async function insertMaterial(client: PoolClient, userId: string, input: InsertMaterialInput): Promise<MaterialRow> {
  const res = await client.query<RawRow>(
    `INSERT INTO materials (user_id, course_id, title, kind, url, storage_path, text_content, tags)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [userId, input.course_id, input.title, input.kind, input.url, input.storage_path, input.text_content, input.tags],
  );
  return mapRow(res.rows[0]!);
}

export interface UpdateMaterialInput {
  title?: string;
  kind?: string;
  course_id?: string | null;
  tags?: string[];
}

export async function updateMaterial(client: PoolClient | undefined, userId: string, id: string, input: UpdateMaterialInput): Promise<MaterialRow | null> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (input.title !== undefined) {
    args.push(input.title);
    sets.push(`title = $${args.length}`);
  }
  if (input.kind !== undefined) {
    args.push(input.kind);
    sets.push(`kind = $${args.length}`);
  }
  if (input.course_id !== undefined) {
    args.push(input.course_id);
    sets.push(`course_id = $${args.length}`);
  }
  if (input.tags !== undefined) {
    args.push(input.tags);
    sets.push(`tags = $${args.length}`);
  }
  if (sets.length === 0) return getMaterialById(client, userId, id);
  args.push(userId, id);
  const res = await (client ?? getPool()).query<RawRow>(
    `UPDATE materials SET ${sets.join(", ")} WHERE user_id = $${args.length - 1} AND id = $${args.length} RETURNING *`,
    args,
  );
  return res.rows[0] ? mapRow(res.rows[0]!) : null;
}

export async function deleteMaterial(client: PoolClient | undefined, userId: string, id: string): Promise<boolean> {
  const res = await (client ?? getPool()).query("DELETE FROM materials WHERE user_id = $1 AND id = $2", [userId, id]);
  return (res.rowCount ?? 0) > 0;
}
