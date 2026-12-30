import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Context } from 'hono';
import type { LinkDropReason, ServerLoad, SystemConnections, SystemDatabase, SystemHealth } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { createUsageSampler, estimateCapacity } from './capacityService';
import { featureAll } from './featureStore';
import { onlineUserCount } from './presenceService';
import { getTrackerSchema } from './trackerDeviceService';

/** The ingestion server reports every 30 seconds; older than this means it is down or cut off. */
const INGESTION_STALE_MS = 2 * 60_000;
const KEEP_MINUTES = 60;
const KEEP_ERRORS = 50;

const startedAt = Date.now();
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

const sampler = createUsageSampler(() => onlineUserCount());
setInterval(() => {
  sampler.sample();
  loopDelay.reset();
}, 30_000).unref();

type Minute = { minute: number; requests: number; errors: number; dropped: number; totalMs: number; slowestMs: number };
const minutes: Minute[] = [];
const recentErrors: SystemHealth['api']['recentErrors'] = [];

function currentMinute(now = Date.now()): Minute {
  const minute = Math.floor(now / 60_000);
  let last = minutes[minutes.length - 1];
  if (!last || last.minute !== minute) {
    last = { minute, requests: 0, errors: 0, dropped: 0, totalMs: 0, slowestMs: 0 };
    minutes.push(last);
    if (minutes.length > KEEP_MINUTES) minutes.shift();
  }
  return last;
}

/** Counts requests, server errors and connections lost before the answer was sent. In memory only. */
export const trackRequests = async (c: Context, next: () => Promise<unknown>) => {
  const start = Date.now();
  const outgoing = (c.env as { outgoing?: { once: (event: string, fn: () => void) => void; writableFinished: boolean } } | undefined)?.outgoing;
  outgoing?.once('close', () => {
    if (!outgoing.writableFinished) currentMinute().dropped += 1;
  });
  await next();
  const ms = Date.now() - start;
  const minute = currentMinute();
  minute.requests += 1;
  minute.totalMs += ms;
  minute.slowestMs = Math.max(minute.slowestMs, ms);
  if (c.res.status >= 500) {
    minute.errors += 1;
    recentErrors.unshift({ at: new Date().toISOString(), method: c.req.method, path: c.req.path, status: c.res.status });
    recentErrors.length = Math.min(recentErrors.length, KEEP_ERRORS);
  }
};

const mb = (bytes: number) => Math.round(bytes / 1048576);

export function serverLoad(): ServerLoad {
  const p99 = loopDelay.percentile(99) / 1e6;
  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    loadAverage: os.loadavg().map((n) => Math.round(n * 100) / 100) as [number, number, number],
    cpuCount: os.cpus().length,
    memoryTotalMb: mb(os.totalmem()),
    memoryFreeMb: mb(os.freemem()),
    processMemoryMb: mb(process.memoryUsage().rss),
    eventLoopDelayMs: Number.isFinite(p99) ? Math.round(p99) : 0,
    ...sampler.usage(),
  };
}

const toMs = (value: string | Date) => (value instanceof Date ? value.getTime() : Date.parse(`${String(value).replace(' ', 'T').replace(/Z$/, '')}Z`));

/** Ingestion-side tables exist only once that server has been updated. */
async function hasTable(db: D1Like, schema: string, table: string): Promise<boolean> {
  return (await featureAll(db, 'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', schema, table)).length > 0;
}

export async function getSystemHealth(db: D1Like): Promise<SystemHealth> {
  const pingStart = performance.now();
  const ping = await featureAll<{ ok: number }>(db, 'SELECT 1 AS ok');
  const responseMs = Math.round((performance.now() - pingStart) * 10) / 10;

  let ingestion: SystemHealth['ingestion'] = null;
  const { schema } = ping.length ? await getTrackerSchema(db) : { schema: null };
  if (schema && (await hasTable(db, schema, 'ingestion_status'))) {
    const [row] = await featureAll<{ updated_at: string | Date; payload: string | object }>(db, `SELECT updated_at, payload FROM \`${schema}\`.ingestion_status WHERE id = 1`);
    if (row) {
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      const updated = toMs(row.updated_at);
      ingestion = { ...payload, capacity: estimateCapacity(payload, 'trackers', payload.linkedTrackers ?? 0), updatedAt: new Date(updated).toISOString(), online: Date.now() - updated <= INGESTION_STALE_MS };
    }
  }

  const load = serverLoad();
  return {
    api: {
      ...load,
      capacity: estimateCapacity(load, 'users', onlineUserCount()),
      minutes: minutes.map((m) => ({
        at: new Date(m.minute * 60_000).toISOString(),
        requests: m.requests,
        errors: m.errors,
        dropped: m.dropped,
        averageMs: m.requests ? Math.round(m.totalMs / m.requests) : 0,
        slowestMs: m.slowestMs,
      })),
      recentErrors: [...recentErrors],
    },
    database: { ok: ping.length > 0, responseMs },
    ingestion,
  };
}

const DATABASE_CACHE_MS = 60_000;
let databaseCache: { at: number; value: SystemDatabase } | null = null;

/** Database size, table by table, and how busy the MySQL server is. Read at most once a minute. */
export async function getSystemDatabase(db: D1Like): Promise<SystemDatabase> {
  if (databaseCache && Date.now() - databaseCache.at < DATABASE_CACHE_MS) return databaseCache.value;
  const { schema } = await getTrackerSchema(db);
  const [tableRows, status, variables, [server]] = await Promise.all([
    featureAll<{ db_name: string; table_name_: string; row_count: number | string | null; data_bytes: number | string | null; index_bytes: number | string | null; created: string | Date | null }>(
      db,
      `SELECT TABLE_SCHEMA AS db_name, TABLE_NAME AS table_name_, TABLE_ROWS AS row_count, DATA_LENGTH AS data_bytes, INDEX_LENGTH AS index_bytes, CREATE_TIME AS created
         FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE' AND (TABLE_SCHEMA = DATABASE() OR TABLE_SCHEMA = ?)`,
      schema ?? '',
    ),
    featureAll<{ Variable_name: string; Value: string }>(db, "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected', 'Threads_running', 'Max_used_connections', 'Uptime', 'Slow_queries')"),
    featureAll<{ Variable_name: string; Value: string }>(db, "SHOW GLOBAL VARIABLES WHERE Variable_name = 'max_connections'"),
    featureAll<{ version: string }>(db, 'SELECT VERSION() AS version'),
  ]);

  const tables = tableRows
    .map((r) => {
      const dataBytes = Number(r.data_bytes ?? 0);
      const indexBytes = Number(r.index_bytes ?? 0);
      const created = r.created ? toMs(r.created) : NaN;
      return { database: r.db_name, name: r.table_name_, rows: Number(r.row_count ?? 0), dataBytes, indexBytes, totalBytes: dataBytes + indexBytes, createdAt: Number.isFinite(created) ? new Date(created).toISOString() : null };
    })
    .sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name));
  const databases = Array.from(new Set(tables.map((t) => t.database))).map((name) => {
    const own = tables.filter((t) => t.database === name);
    return { name, tables: own.length, totalBytes: own.reduce((n, t) => n + t.totalBytes, 0) };
  });

  const values = new Map([...status, ...variables].map((r) => [r.Variable_name, Number(r.Value)]));
  const value: SystemDatabase = {
    version: server?.version ?? null,
    uptimeSeconds: values.get('Uptime') ?? null,
    connections: values.has('Threads_connected')
      ? { open: values.get('Threads_connected')!, active: values.get('Threads_running') ?? 0, mostUsed: values.get('Max_used_connections') ?? 0, limit: values.get('max_connections') ?? 0 }
      : null,
    slowQueries: values.get('Slow_queries') ?? null,
    totalBytes: tables.reduce((n, t) => n + t.totalBytes, 0),
    dataBytes: tables.reduce((n, t) => n + t.dataBytes, 0),
    indexBytes: tables.reduce((n, t) => n + t.indexBytes, 0),
    databases,
    tables,
    checkedAt: new Date().toISOString(),
  };
  // A failed read is not worth remembering.
  if (tables.length > 0) databaseCache = { at: Date.now(), value };
  return value;
}

const REASONS: LinkDropReason[] = ['server', 'network', 'replaced', 'tracker'];
const noDrops = (): Record<LinkDropReason, number> => ({ server: 0, network: 0, replaced: 0, tracker: 0 });

/** Tracker links and how often they ended in the last 24 hours, worst first. `devices` are those the viewer may see. */
export async function getSystemConnections(db: D1Like, devices: DeviceRecord[]): Promise<SystemConnections> {
  const { schema } = await getTrackerSchema(db);
  const available = !!schema && (await hasTable(db, schema, 'device_link_drops'));
  const rows = available
    ? await featureAll<{ imei: string; reason: LinkDropReason; drops: number | string; last_at: string | Date }>(
        db,
        `SELECT imei, reason, SUM(drops) AS drops, MAX(last_at) AS last_at FROM \`${schema}\`.device_link_drops
          WHERE hour_at >= UTC_TIMESTAMP() - INTERVAL 24 HOUR GROUP BY imei, reason`,
      )
    : [];

  const byImei = new Map<string, { drops: Record<LinkDropReason, number>; lastMs: number }>();
  for (const row of rows) {
    if (!REASONS.includes(row.reason)) continue;
    const entry = byImei.get(row.imei) ?? { drops: noDrops(), lastMs: 0 };
    entry.drops[row.reason] += Number(row.drops);
    entry.lastMs = Math.max(entry.lastMs, toMs(row.last_at) || 0);
    byImei.set(row.imei, entry);
  }

  const sum = (d: Record<LinkDropReason, number>) => REASONS.reduce((n, r) => n + d[r], 0);
  const trackers = devices
    .filter((d) => d.imei && d.connection)
    .map((d) => {
      const entry = byImei.get(d.imei as string);
      return {
        deviceId: d.id,
        name: d.name,
        imei: d.imei as string,
        tenantId: d.tenantId,
        ipAddress: d.ipAddress ?? null,
        connection: d.connection!,
        drops: entry?.drops ?? noDrops(),
        lastDropAt: entry?.lastMs ? new Date(entry.lastMs).toISOString() : null,
      };
    })
    .sort((a, b) => sum(b.drops) - sum(a.drops) || a.name.localeCompare(b.name));

  // Totals cover the trackers listed, plus (reported separately) connections that never said who they were.
  const totals = noDrops();
  for (const t of trackers) for (const r of REASONS) totals[r] += t.drops[r];
  const unidentified = byImei.get('');
  return { available, totals, unidentifiedDrops: unidentified ? sum(unidentified.drops) : 0, trackers };
}
