import type { D1Like } from '../types';
import { ensureFeatureTables, featureRun } from './featureStore';

/** App events and sign-in history are kept for a year. */
const KEEP_DAYS = 365;
const BATCH = 5000;

export async function pruneOldRecords(db: D1Like, now = Date.now()): Promise<void> {
  await featureRun(db, 'DELETE FROM sessions WHERE expires_at < ?', new Date(now).toISOString());
  if (!(await ensureFeatureTables(db))) return;
  const cutoff = new Date(now - KEEP_DAYS * 86_400_000).toISOString();
  for (const table of ['fleet_app_events', 'fleet_sign_ins']) {
    // In batches, so a big clean-up never locks the table for long.
    while (((await featureRun(db, `DELETE FROM ${table} WHERE created_at < ? LIMIT ${BATCH}`, cutoff)).affectedRows ?? 0) >= BATCH);
  }
}

export function startRetentionJob(db: D1Like): void {
  const run = () => void pruneOldRecords(db).catch((err) => console.error('[retention] failed:', err instanceof Error ? err.message : err));
  run();
  setInterval(run, 24 * 60 * 60_000).unref();
}
