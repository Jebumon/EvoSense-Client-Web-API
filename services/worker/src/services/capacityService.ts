import fs from 'node:fs';
import os from 'node:os';
import type { ServerCapacity, ServerLoad } from '@evosensefleet/shared';

const KEEP_MS = 60 * 60_000;

function readOpenFileLimit(): number | null {
  try {
    const match = /^Max open files\s+(\d+)/m.exec(fs.readFileSync('/proc/self/limits', 'utf8'));
    return match ? Number(match[1]) : null;
  } catch {
    return null; // not Linux
  }
}

const machineTimes = () =>
  os.cpus().reduce(
    (sum, { times }) => {
      const total = times.user + times.nice + times.sys + times.idle + times.irq;
      return { busy: sum.busy + total - times.idle, total: sum.total + total };
    },
    { busy: 0, total: 0 },
  );

const round = (n: number) => Math.round(n * 100) / 100;

/** Processor use of this machine and this process, with the last hour's average per user. (The tracker server has its own copy.) */
export function createUsageSampler(countUnits: () => number) {
  const samples: Array<{ at: number; ms: number; cpu: number; units: number }> = [];
  let last = { at: Date.now(), machine: machineTimes(), own: process.cpuUsage() };
  let cpuPercent: number | null = null;
  let processCpuPercent: number | null = null;

  return {
    sample(now = Date.now()) {
      const ms = now - last.at;
      if (ms < 1000) return;
      const machine = machineTimes();
      const own = process.cpuUsage(last.own);
      const total = machine.total - last.machine.total;
      if (total > 0) cpuPercent = round(((machine.busy - last.machine.busy) / total) * 100);
      processCpuPercent = round(((own.user + own.system) / 1000 / ms) * 100);
      samples.push({ at: now, ms, cpu: processCpuPercent, units: countUnits() });
      while (samples.length && now - samples[0].at > KEEP_MS) samples.shift();
      last = { at: now, machine, own: process.cpuUsage() };
    },
    usage(): Pick<ServerLoad, 'cpuPercent' | 'processCpuPercent' | 'lastHour' | 'openFileLimit'> {
      const ms = samples.reduce((n, s) => n + s.ms, 0);
      const average = (pick: (s: (typeof samples)[number]) => number) => (ms ? round(samples.reduce((n, s) => n + pick(s) * s.ms, 0) / ms) : 0);
      return {
        cpuPercent,
        processCpuPercent,
        lastHour: { minutes: Math.round(ms / 60_000), processCpuPercent: average((s) => s.cpu), units: average((s) => s.units) },
        openFileLimit: readOpenFileLimit(),
      };
    },
  };
}

/** The service runs on one core; past this it starts to lag. */
const SAFE_PROCESS_PERCENT = 70;
const SAFE_MACHINE_PERCENT = 80;
const KEEP_MEMORY_FREE = 0.1;
const SAFE_FILES = 0.9;
/** Memory set aside for each one more, on the high side. */
const MB_PER_UNIT = { trackers: 0.15, users: 1 };
const MIN_MINUTES = 5;
/** Measurements from a few users say little about thousands, so an estimate stops at this many times today's number. */
const MAX_TIMES = 100;

/**
 * How many more trackers or users this server can take before the first of processor, memory or open
 * connections runs out. All its processor use is put down to those connected now, although some of it is
 * fixed, so the estimate is on the low side. It cannot see the database's own limits.
 */
export function estimateCapacity(load: ServerLoad, kind: 'trackers' | 'users', now: number): ServerCapacity {
  const { lastHour, cpuPercent } = load;
  if (!lastHour || lastHour.minutes < MIN_MINUTES) return { kind, now, more: null, atLeast: false, limitedBy: null, reason: 'measuring' };
  if (lastHour.units < 0.5) return { kind, now, more: null, atLeast: false, limitedBy: null, reason: 'nobody' };

  const cost = Math.max(lastHour.processCpuPercent / lastHour.units, 1e-6);
  const rooms: Array<[NonNullable<ServerCapacity['limitedBy']>, number]> = [
    ['processor', (SAFE_PROCESS_PERCENT - lastHour.processCpuPercent) / cost],
    ['processor', ((SAFE_MACHINE_PERCENT - (cpuPercent ?? 0)) * load.cpuCount) / cost],
    ['memory', (load.memoryFreeMb - load.memoryTotalMb * KEEP_MEMORY_FREE) / MB_PER_UNIT[kind]],
  ];
  if (load.openFileLimit) rooms.push(['connections', load.openFileLimit * SAFE_FILES - now]);
  const [limitedBy, room] = rooms.reduce((least, next) => (next[1] < least[1] ? next : least));

  const most = Math.max(1, now, Math.round(lastHour.units)) * MAX_TIMES;
  const atLeast = room > most;
  const more = Math.max(0, Math.floor(Math.min(room, most)));
  // Two meaningful digits: it is an estimate.
  const step = 10 ** Math.max(0, String(more).length - 2);
  return { kind, now, more: Math.floor(more / step) * step, atLeast, limitedBy: atLeast ? null : limitedBy, reason: null };
}
