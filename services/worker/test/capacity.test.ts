import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerLoad } from '@evosensefleet/shared';
import { createUsageSampler, estimateCapacity } from '../src/services/capacityService';

const load = (over: Partial<ServerLoad> = {}): ServerLoad => ({
  startedAt: '', uptimeSeconds: 1, loadAverage: [0, 0, 0], cpuCount: 2, memoryTotalMb: 1000, memoryFreeMb: 600, processMemoryMb: 80, eventLoopDelayMs: 20,
  cpuPercent: 10, processCpuPercent: 5, lastHour: { minutes: 60, processCpuPercent: 5, units: 50 }, openFileLimit: 10000, ...over,
});

test('capacity: the first thing to run out decides', () => {
  // 0.1% of a core each: (70 - 5) / 0.1 = 650 more.
  const cpu = estimateCapacity(load(), 'trackers', 50);
  assert.deepEqual([cpu.more, cpu.limitedBy, cpu.atLeast], [650, 'processor', false]);
  // 150 MB may be used at 1 MB each.
  assert.deepEqual([estimateCapacity(load({ memoryFreeMb: 250 }), 'users', 50).more, estimateCapacity(load({ memoryFreeMb: 250 }), 'users', 50).limitedBy], [150, 'memory']);
  assert.deepEqual([estimateCapacity(load({ openFileLimit: 100 }), 'trackers', 50).more, estimateCapacity(load({ openFileLimit: 100 }), 'trackers', 50).limitedBy], [40, 'connections']);
  assert.equal(estimateCapacity(load({ memoryFreeMb: 50 }), 'trackers', 50).more, 0);
});

test('capacity: says nothing without measurements, and does not stretch a few users to thousands', () => {
  assert.equal(estimateCapacity(load({ lastHour: { minutes: 2, processCpuPercent: 1, units: 5 } }), 'users', 5).reason, 'measuring');
  assert.equal(estimateCapacity(load({ lastHour: { minutes: 60, processCpuPercent: 1, units: 0 } }), 'users', 0).reason, 'nobody');
  const few = estimateCapacity(load({ lastHour: { minutes: 60, processCpuPercent: 0.01, units: 2 } }), 'users', 2);
  assert.deepEqual([few.more, few.atLeast, few.limitedBy], [200, true, null]);
});

test('usage: processor use is measured between samples', () => {
  const sampler = createUsageSampler(() => 4);
  assert.equal(sampler.usage().cpuPercent, null);
  sampler.sample(Date.now() + 60_000);
  const usage = sampler.usage();
  assert.ok(usage.processCpuPercent! >= 0 && usage.processCpuPercent! < 100);
  assert.deepEqual([usage.lastHour.units, usage.lastHour.minutes], [4, 1]);
});
