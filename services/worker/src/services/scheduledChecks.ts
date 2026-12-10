import type { D1Like } from '../types';
import { getAssetsFromDb, getCompaniesFromDb, getDevicesFromDb, getUsersFromDb } from './dbReadService';
import { getAllNotificationSettings, insertNotification, recipientsFor, type NotificationPayload } from './notificationService';
import { listMaintenance, withStatus } from './maintenanceService';
import { getOdometers } from './odometerService';
import { daysUntil, listDevicePlans } from './planService';

/**
 * Reminders that depend on the calendar rather than on a tracker report: maintenance coming due or overdue, and
 * a device's plan about to expire (30, 7 and 1 days before, and once it has). Each one is sent once per
 * (record, due date, stage), so running this often is safe.
 */
export async function runScheduledChecks(db: D1Like, now = Date.now()): Promise<number> {
  const [companies, devices, assets, users, settings, records, odometers, plans] = await Promise.all([
    getCompaniesFromDb(db), getDevicesFromDb(db), getAssetsFromDb(db), getUsersFromDb(db),
    getAllNotificationSettings(db), listMaintenance(db), getOdometers(db), listDevicePlans(db),
  ]);
  let sent = 0;
  const send = async (dedupe: string, subject: { id: string; tenantId: string }, assetId: string | undefined, payload: NotificationPayload) => {
    const asset = assetId ? assets.find((a) => a.id === assetId) : undefined;
    for (const user of recipientsFor({ type: payload.type }, subject, asset, undefined, users, companies, settings)) {
      await insertNotification(db, user.id, dedupe, payload);
      sent += 1;
    }
  };

  for (const record of records) {
    const asset = assets.find((a) => a.id === record.assetId);
    if (!asset) continue;
    const checked = withStatus(record, odometers.get(asset.id), now);
    if (checked.status !== 'due_soon' && checked.status !== 'overdue') continue;
    const overdue = checked.status === 'overdue';
    await send(
      `maintenance_due:${record.id}:${checked.status}:${record.nextDueDate ?? ''}:${record.nextDueOdometerM ?? ''}`,
      { id: asset.deviceId || asset.id, tenantId: asset.tenantId },
      asset.id,
      {
        type: 'maintenance_due',
        title: `${asset.name}: ${record.name} ${overdue ? 'is overdue' : 'is due soon'}`,
        message: `${record.name} for ${asset.name} ${overdue ? 'is overdue' : 'is coming due'}${record.nextDueDate ? ` (due ${record.nextDueDate})` : ''}.`,
        deviceId: asset.deviceId ?? '',
        assetId: asset.id,
        assetName: asset.name,
        createdAt: new Date(now).toISOString(),
      },
    );
  }

  for (const plan of plans.values()) {
    const device = devices.find((d) => d.id === plan.deviceId);
    if (!device) continue;
    const days = daysUntil(plan.expiresAt, now);
    const stage = days < 0 ? 'expired' : days <= 1 ? '1' : days <= 7 ? '7' : days <= 30 ? '30' : null;
    if (!stage) continue;
    const asset = assets.find((a) => a.deviceId === device.id);
    const label = asset?.name ?? device.name;
    await send(
      `plan_expiring:${device.id}:${plan.expiresAt}:${stage}`,
      device,
      asset?.id,
      {
        type: 'plan_expiring',
        title: days < 0 ? `${label}: platform plan expired` : `${label}: plan expires ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}`,
        message: `The ${plan.planName} plan of ${label} ${days < 0 ? `expired on ${plan.expiresAt}` : `ends on ${plan.expiresAt}`}. Buy more validity to keep the device on the platform.`,
        deviceId: device.id,
        deviceName: device.name,
        assetId: asset?.id,
        assetName: asset?.name,
        createdAt: new Date(now).toISOString(),
      },
    );
  }
  return sent;
}
