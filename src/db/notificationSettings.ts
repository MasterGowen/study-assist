/**
 * src/db/notificationSettings.ts — репозиторий notification_settings.
 * Каналы v1: telegram/webchat (enum §2.1-10); тихие часы — int4range.
 *
 * Тихие часы, переходящие через полночь (API-представление [a,b) с a > b,
 * напр. [23,7)), храним сдвинутым: [a, b+24) (напр. [23,31)). PG int4range
 * требует lower <= upper, прямой [23,7) невалиден; сдвиг обратим и
 * недвусмысленен: stored.upper > 24 => overnight-окно, API возвращает
 * [a, upper-24). Проверка «now в тихих часах» (F2): h в [a, upper) или
 * h+24 в [a, upper).
 */
import { getPool } from "./pool.js";

export interface NotificationSettingsRow {
  user_id: string;
  morning_digest_at: string; // 'HH:MM'
  quiet_hours: [number, number] | null; // API-представление [a,b), 0..24
  default_channels: string[]; // reminder_channel[]
  digest_enabled: boolean;
}

/** API [a,b) -> PG int4range-literal (overnight: [a, b+24)). */
export function quietToRangeLiteral(q: [number, number] | null): string | null {
  if (q === null) return null;
  const [a, b] = q;
  return a === b ? null : `[${a},${b <= a ? b + 24 : b})`;
}

/** PG "[a,b)" -> API [a,b) (overnight: upper-24). */
export function rangeToQuiet(raw: unknown): [number, number] | null {
  if (raw === null || raw === undefined) return null;
  const m = String(raw).match(/^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$/);
  if (!m) return null;
  let a = Number(m[1]);
  let b = Number(m[2]);
  if (b > 24) b -= 24;
  if (a === b) return null;
  return [a, b];
}

/** PG array enum: pg отдаёт текст "{a,b}" (или [] для известного типа) — нормализуем. */
function parseChannels(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[];
  if (raw === null || raw === undefined) return [];
  const s = String(raw).replace(/^\{|\}$/g, "");
  if (s === "") return [];
  return s.split(",");
}

function toRow(res: { rows: Array<Record<string, unknown>> }): NotificationSettingsRow | null {
  const r = res.rows[0];
  if (!r) return null;
  return {
    user_id: r.user_id as string,
    morning_digest_at: r.morning_digest_at as string,
    quiet_hours: rangeToQuiet(r.quiet_hours),
    default_channels: parseChannels(r.default_channels),
    digest_enabled: r.digest_enabled as boolean,
  };
}

const SELECT_SQL = `
  SELECT user_id,
         to_char(morning_digest_at, 'HH24:MI') AS morning_digest_at,
         quiet_hours,
         default_channels,
         digest_enabled
  FROM notification_settings`;

export async function getNotificationSettings(userId: string): Promise<NotificationSettingsRow | null> {
  const res = await getPool().query(`${SELECT_SQL} WHERE user_id = $1`, [userId]);
  return toRow(res);
}

/**
 * Пакетное обновление существующей строки (bootstrap создаёт её при первом старте).
 * Возвращает null, если строки нет (404 на уровне API).
 */
export async function updateNotificationSettings(
  userId: string,
  patch: {
    morning_digest_at?: string;
    quiet_hours?: [number, number] | null;
    default_channels?: string[];
    digest_enabled?: boolean;
  },
): Promise<NotificationSettingsRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.morning_digest_at !== undefined) {
    values.push(patch.morning_digest_at);
    sets.push(`morning_digest_at = $${values.length}::time`);
  }
  if (patch.quiet_hours !== undefined) {
    values.push(quietToRangeLiteral(patch.quiet_hours));
    sets.push(`quiet_hours = $${values.length}::int4range`);
  }
  if (patch.default_channels !== undefined) {
    values.push(`{${patch.default_channels.join(",")}}`);
    sets.push(`default_channels = $${values.length}::reminder_channel[]`);
  }
  if (patch.digest_enabled !== undefined) {
    values.push(patch.digest_enabled);
    sets.push(`digest_enabled = $${values.length}`);
  }
  if (sets.length === 0) return getNotificationSettings(userId);
  values.push(userId);
  await getPool().query(
    `UPDATE notification_settings SET ${sets.join(", ")} WHERE user_id = $${values.length}`,
    values,
  );
  return getNotificationSettings(userId);
}
