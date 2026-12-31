import type { D1Like } from '../types';
import { getTrackerSchema } from './trackerDeviceService';

type PayloadTable = 'devices' | 'alerts' | 'drivers' | 'assets' | 'users' | 'companies';

/**
 * The database adapter reports a failed statement as success, so these helpers read the row back and
 * return false when the write did not take effect (instead of letting the app claim it worked).
 */

/** Inserts or replaces one payload row; true when the stored row now holds exactly this payload. */
export async function savePayloadRow(db: D1Like, table: PayloadTable, id: string, payload: unknown): Promise<boolean> {
  const json = JSON.stringify(payload);
  await db
    .prepare(`INSERT INTO ${table} (id, payload, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)`)
    .bind(id, json, new Date().toISOString())
    .run();
  const row = await db.prepare(`SELECT payload FROM ${table} WHERE id = ?`).bind(id).first<{ payload: string }>();
  return row?.payload === json;
}

/**
 * Whether `devices` in this database is this app's own table of payload rows. When the ingestion server uses the
 * same database, that name is its table of trackers, which has no `payload` column and is not ours to write.
 */
export async function ownsDevicesTable(db: D1Like): Promise<boolean> {
  return !(await getTrackerSchema(db)).isCurrentDatabase;
}

/** Rows in a table, or null when the database did not answer. */
export async function countRows(db: D1Like, table: 'companies' | 'users'): Promise<number | null> {
  const row = await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).bind().first<{ count: number | string }>();
  return row ? Number(row.count) : null;
}

/** Deletes one payload row; true when the row is gone afterwards. */
export async function deletePayloadRow(db: D1Like, table: PayloadTable, id: string): Promise<boolean> {
  await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
  const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first<{ id: string }>();
  return !row;
}
