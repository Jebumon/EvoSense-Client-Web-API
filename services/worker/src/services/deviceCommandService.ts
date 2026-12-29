import type { D1Like, DeviceRecord } from '../types';
import { getTrackerSchema, resolveTrackerId } from './trackerDeviceService';

/**
 * Commands for trackers: the web app queues rows in `device_commands`; the ingestion backend sends
 * them to the tracker when it is connected and writes the reply back into the same row.
 * Command format: one line starting with '$' (Astra, e.g. `$TEST`) or '#' (EvolvSense's own ES models, e.g. `#STAT`).
 */

export type DeviceCommandStatus = 'queued' | 'sent' | 'responded' | 'no_response' | 'failed' | 'cancelled' | 'unsolicited';

export type DeviceCommandRow = {
  id: number;
  command: string | null;
  status: DeviceCommandStatus;
  queuedAt: string | null;
  queuedBy: string | null;
  sentAt: string | null;
  response: string | null;
  responseAt: string | null;
  error: string | null;
};

/** Same definition as the ingestion backend's (device-commands.js), so whichever starts first creates it. */
export function deviceCommandsTableSql(q: string): string {
  return `CREATE TABLE IF NOT EXISTS ${q}.device_commands (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_id INT UNSIGNED NULL,
  imei VARCHAR(20) NOT NULL,
  command VARCHAR(200) NULL,
  status ENUM('queued','sent','responded','no_response','failed','cancelled','unsolicited') NOT NULL DEFAULT 'queued',
  queued_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  queued_by VARCHAR(190) NULL,
  queued_by_user_id VARCHAR(64) NULL,
  sent_at DATETIME(3) NULL,
  response TEXT NULL,
  response_at DATETIME(3) NULL,
  error VARCHAR(255) NULL,
  PRIMARY KEY (id),
  INDEX idx_cmd_imei_status (imei, status, queued_at),
  INDEX idx_cmd_device (device_id, queued_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
}

/** One printable ASCII line starting with '$' or '#', at most 200 characters. */
export function validateCommand(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const command = text.trim();
  return /^[$#][\x20-\x7e]{1,199}$/.test(command) ? command : null;
}

const tableReady = new Map<string, Promise<boolean>>();

export async function ensureDeviceCommandsTable(db: D1Like): Promise<string | null> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return null;
  const q = `\`${schema}\``;
  let ready = tableReady.get(schema);
  if (!ready) {
    ready = (async () => {
      if (!db.exec) return false;
      try {
        await db.exec(deviceCommandsTableSql(q));
        console.log(`[commands] device_commands ready in ${q}`);
        return true;
      } catch (err) {
        console.error('[commands] could not create device_commands:', err instanceof Error ? err.message : err);
        tableReady.delete(schema); // retry on a later call
        return false;
      }
    })();
    tableReady.set(schema, ready);
  }
  return (await ready) ? q : null;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const d = new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

type RawRow = {
  id: number;
  command: string | null;
  status: DeviceCommandStatus;
  queued_at: unknown;
  queued_by: string | null;
  sent_at: unknown;
  response: string | null;
  response_at: unknown;
  error: string | null;
};

function mapRow(row: RawRow): DeviceCommandRow {
  return {
    id: Number(row.id),
    command: row.command,
    status: row.status,
    queuedAt: iso(row.queued_at),
    queuedBy: row.queued_by,
    sentAt: iso(row.sent_at),
    response: row.response,
    responseAt: iso(row.response_at),
    error: row.error,
  };
}

const SELECT_COLUMNS = 'id, command, status, queued_at, queued_by, sent_at, response, response_at, error';

/** Commands and replies for a device, newest first. */
export async function listDeviceCommands(db: D1Like, device: DeviceRecord, limit = 200, offset = 0): Promise<DeviceCommandRow[]> {
  if (!device.imei) return [];
  const q = await ensureDeviceCommandsTable(db);
  if (!q) return [];
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const safeOffset = Math.max(0, Math.min(100_000, Math.floor(offset) || 0));
  const rows = await db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM ${q}.device_commands WHERE imei = ? ORDER BY COALESCE(queued_at, response_at) DESC, id DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`)
    .bind(device.imei)
    .all<RawRow>();
  return (Array.isArray(rows) ? rows : []).map(mapRow);
}

export async function queueDeviceCommand(
  db: D1Like,
  device: DeviceRecord,
  command: string,
  user: { id: string; name?: string; email?: string },
): Promise<DeviceCommandRow | null> {
  if (!device.imei) return null;
  const q = await ensureDeviceCommandsTable(db);
  if (!q) return null;
  const trackerId = await resolveTrackerId(db, q, device);
  const queuedBy = [user.name, user.email ? `<${user.email}>` : null].filter(Boolean).join(' ').slice(0, 190) || user.id;
  const result = (await db
    .prepare(`INSERT INTO ${q}.device_commands (device_id, imei, command, status, queued_at, queued_by, queued_by_user_id) VALUES (?, ?, ?, 'queued', UTC_TIMESTAMP(3), ?, ?)`)
    .bind(trackerId ? Number(trackerId) : null, device.imei, command, queuedBy, user.id.slice(0, 64))
    .run()) as { insertId?: number } | null;
  const id = result?.insertId;
  if (!id) return null;
  const rows = await db.prepare(`SELECT ${SELECT_COLUMNS} FROM ${q}.device_commands WHERE id = ?`).bind(id).all<RawRow>();
  return Array.isArray(rows) && rows[0] ? mapRow(rows[0]) : null;
}

/** Cancels a command that has not been sent yet. False if it was already sent (or isn't this device's). */
export async function cancelDeviceCommand(db: D1Like, device: DeviceRecord, commandId: number): Promise<boolean> {
  if (!device.imei) return false;
  const q = await ensureDeviceCommandsTable(db);
  if (!q) return false;
  const result = (await db
    .prepare(`UPDATE ${q}.device_commands SET status = 'cancelled' WHERE id = ? AND imei = ? AND status = 'queued'`)
    .bind(commandId, device.imei)
    .run()) as { affectedRows?: number } | null;
  return (result?.affectedRows ?? 0) > 0;
}
