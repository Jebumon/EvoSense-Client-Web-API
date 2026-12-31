import path from 'path';
import { config as dotenvConfig } from 'dotenv';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '../../../.env');
dotenvConfig({ path: envPath });

import { serve } from '@hono/node-server';
import app from './index';
import { getDatabaseAdapter } from './db';
import { hydrateStateIfNeeded } from './services/stateService';
import { startTripSyncJob } from './services/tripStoreService';
import { getDevicesFromDb } from './services/dbReadService';
import { startDeviceProcessorJob } from './services/deviceProcessor';
import { giveModelPermissions, startDeviceModelSync } from './services/deviceModelService';
import { importOldEvents } from './services/auditService';
import { startRetentionJob } from './services/retentionService';
import { disablePublishedPasswords, upgradeOldPasswords } from './services/passwordUpgradeService';
import { ensureFirstSuperUser } from './services/superUserService';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD_UPGRADE_DELAY_MS = 10 * 60_000;

async function bootstrap() {
  console.log('---------------------------------------------------------');
  console.log('🚀 EvoSenseFleet Telematics Web API Backend starting...');
  console.log(`📌 Platform: Node.js ${process.version} (OCI Ready)`);
  console.log(`📌 Environment: ${process.env.NODE_ENV || 'production'}`);
  console.log('---------------------------------------------------------');

  // Perform initial database hydration on boot
  const mockContext: any = {
    env: {
      DB: getDatabaseAdapter(),
    },
  };
  try {
    await hydrateStateIfNeeded(mockContext);
    console.log('✅ Initial database state hydrated successfully');
    await ensureFirstSuperUser(mockContext.env.DB);
    await disablePublishedPasswords(mockContext.env.DB);
    await giveModelPermissions(mockContext.env.DB);
    await importOldEvents(mockContext.env.DB);
    startRetentionJob(mockContext.env.DB);
  } catch (err) {
    console.warn('⚠️ Warning: Initial database hydration notice:', err);
  }

  const server = serve(
    {
      fetch: app.fetch,
      port: PORT,
      hostname: HOST,
    },
    (info) => {
      console.log(`🟢 EvoSenseFleet Web API is live at http://${info.address}:${info.port}`);
      console.log(`📡 Health / Root API: http://${info.address}:${info.port}/api/overview`);
      console.log('---------------------------------------------------------');
    }
  );

  // Earlier versions cannot read the stronger form, so wait until a failed deploy would have been rolled back.
  setTimeout(() => {
    upgradeOldPasswords(getDatabaseAdapter()).catch((err) => console.warn('⚠️ Old passwords not strengthened:', err));
  }, PASSWORD_UPGRADE_DELAY_MS).unref();

  // Keep the trips table current (creates it on first run). Failures only log; the API keeps serving.
  try {
    const db = getDatabaseAdapter();
    startTripSyncJob(db, () => getDevicesFromDb(db));
  } catch (err) {
    console.warn('⚠️ Trip sync not started:', err);
  }

  // Hand the tracker server the current device models, also when it is updated or restarted later.
  startDeviceModelSync(getDatabaseAdapter());

  // Geofence / notification / odometer processing. Failures only log; the API keeps serving.
  try {
    startDeviceProcessorJob(getDatabaseAdapter());
  } catch (err) {
    console.warn('⚠️ Device processor not started:', err);
  }

  const shutdown = () => {
    console.log('\n🛑 Shutting down EvoSenseFleet Web API server gracefully...');
    server.close(() => {
      console.log('👋 Server closed.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
  console.error('❌ Boot error:', err);
  process.exit(1);
});
