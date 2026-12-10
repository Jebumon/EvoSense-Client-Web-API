import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Asset, Company, DevicePlan, Driver, FleetAlert, MaintenanceRecord } from '@evosensefleet/shared';
import type { DeviceRecord } from '../src/types';
import { buildInsights } from '../src/services/insightService';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const co = (id: string, parent: string | null): Company => ({ id, name: id.toUpperCase(), parentCompanyId: parent, status: 'active', createdAt: '' });
const dev = (id: string, tenantId: string, over: Partial<DeviceRecord> = {}): DeviceRecord => ({ id, name: `Device ${id}`, tenantId, status: 'online', location: '', lastSeen: '', battery: 0, temperature: 0, speed: 0, createdAt: '', ...over }) as DeviceRecord;
const asset = (over: Partial<Asset>): Asset => ({ id: 'a1', name: 'Van 1', type: 'van', status: 'active', location: '', createdAt: '', tenantId: 'acme', ...over });
const alert = (deviceId: string, type: string, createdAt: string): FleetAlert => ({ id: `${deviceId}-${type}`, deviceId, type, severity: 'high', title: '', message: '', createdAt });

const base = {
  now: NOW, from: Date.parse('2026-11-10T00:00:00Z'), to: NOW, companyId: 'parent',
  companies: [co('parent', null), co('acme', 'parent'), co('other', 'parent'), co('acme-sub', 'acme')],
  devices: [dev('d1', 'acme', { assetName: 'Van 1', batteryLevel: 80 }), dev('d2', 'acme-sub', { status: 'offline' }), dev('d3', 'other')],
  assets: [asset({ deviceId: 'd1', driverId: 'dr1' }), asset({ id: 'a2', name: 'Crane', type: 'crane', tenantId: 'other' })],
  drivers: [{ id: 'dr1', name: 'Sam' } as Driver],
  alerts: [alert('d1', 'towing', '2026-12-01T00:00:00Z'), alert('d1', 'low_battery', '2026-12-02T00:00:00Z'), alert('d1', 'towing', '2026-01-01T00:00:00Z'), alert('d3', 'panic', '2026-12-03T00:00:00Z')],
  maintenance: [
    { id: 'm1', assetId: 'a1', tenantId: 'acme', kind: 'service', name: 'Service', nextDueDate: '2026-12-01', history: [], createdAt: '', updatedAt: '' } as MaintenanceRecord,
    { id: 'm2', assetId: 'a1', tenantId: 'acme', kind: 'oil_change', name: 'Oil', nextDueOdometerM: 50_500_000, history: [], createdAt: '', updatedAt: '' } as MaintenanceRecord,
  ],
  odometers: new Map([['a1', 50_000_000]]),
  plans: new Map<string, DevicePlan>([
    ['d1', { deviceId: 'd1', tenantId: 'acme', planName: 'Basic', startedAt: '2026-01-01', expiresAt: '2026-12-31', updatedAt: '' }],
    ['d3', { deviceId: 'd3', tenantId: 'other', planName: 'Basic', startedAt: '2025-01-01', expiresAt: '2026-06-30', updatedAt: '' }],
  ]),
  trips: new Map([['d1', { trips: 4, distanceM: 120_000, drivingSeconds: 7200, idleSeconds: 600, maxSpeedKph: 96 }], ['d3', { trips: 1, distanceM: 5_000, drivingSeconds: 600, idleSeconds: 0, maxSpeedKph: 40 }]]),
};

test('device rows: trips, alerts in the period only, plan status, average speed', () => {
  const r = buildInsights(base);
  const d1 = r.devices.find((d) => d.deviceId === 'd1')!;
  assert.deepEqual([d1.trips, d1.distanceM, d1.alerts, d1.avgSpeedKph, d1.planStatus], [4, 120_000, 2, 60, 'expiring']);
  assert.equal(d1.companyName, 'ACME');
  assert.equal(r.devices.find((d) => d.deviceId === 'd2')!.planStatus, 'no_plan');
  assert.equal(r.devices.find((d) => d.deviceId === 'd3')!.planStatus, 'expired');
  assert.deepEqual(r.devices.map((d) => d.deviceId), ['d1', 'd3', 'd2']); // most distance first
});

test('asset rows: device totals, driver, odometer for vehicles only, maintenance', () => {
  const r = buildInsights(base);
  const van = r.assets.find((a) => a.assetId === 'a1')!;
  assert.deepEqual([van.distanceM, van.driverName, van.odometerM, van.maintenanceOverdue, van.maintenanceDueSoon], [120_000, 'Sam', 50_000_000, 1, 1]);
  assert.equal(van.nextMaintenance, 'Service · 2026-12-01');
  assert.equal(r.assets.find((a) => a.assetId === 'a2')!.odometerM, undefined);
});

test('company totals and the per-company breakdown', () => {
  const c = buildInsights(base).company;
  assert.deepEqual([c.devices, c.online, c.offline, c.assets, c.vehicles, c.trips, c.distanceM, c.alerts], [3, 2, 1, 2, 1, 5, 125_000, 3]);
  assert.deepEqual(c.alertsByType, { towing: 1, low_battery: 1, panic: 1 });
  assert.deepEqual([c.plansExpiring, c.plansExpired, c.devicesWithoutPlan, c.maintenanceOverdue, c.maintenanceDueSoon], [1, 1, 1, 1, 1]);
  assert.deepEqual(c.byCompany.map((r) => [r.companyId, r.devices]).sort(), [['acme', 1], ['acme-sub', 1], ['other', 1], ['parent', 0]]);
});

test('a company insight covers that company and the ones under it only', () => {
  const r = buildInsights({ ...base, companyId: 'acme' });
  assert.deepEqual(r.devices.map((d) => d.deviceId).sort(), ['d1', 'd2']);
  assert.equal(r.company.assets, 1);
  assert.equal(r.companyName, 'ACME');
  assert.equal(r.company.alerts, 2);
});
