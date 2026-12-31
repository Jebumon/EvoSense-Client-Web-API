import path from 'path';
import { config as dotenvConfig } from 'dotenv';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '../../../.env');
dotenvConfig({ path: envPath });

import { Hono } from 'hono';
import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import deviceRoutes from './routes/devices';
import deviceModelRoutes from './routes/deviceModels';
import telemetryRoutes from './routes/telemetry';
import companyRoutes from './routes/companies';
import dataRoutes from './routes/data';
import systemRoutes from './routes/system';
import serviceDeskRoutes from './routes/serviceDesk';
import { createCors } from './middleware/cors';
import { logger } from './middleware/logger';
import { dbMiddleware } from './middleware/dbMiddleware';
import { hydrateStateIfNeeded } from './services/stateService';
import { revokedTokens, tokenFrom } from './services/sessionService';
import { touchSession } from './services/presenceService';
import { trackRequests } from './services/systemHealthService';

const app = new Hono();

app.use('*', logger);
app.use('*', trackRequests);
app.use('*', createCors());
app.use('*', dbMiddleware);
app.use('/api/*', async (c, next) => {
  // A session ended here gets a clear answer, so that the app goes back to its sign-in page.
  if (revokedTokens.has(tokenFrom(c)) && !c.req.path.startsWith('/api/auth/log')) {
    return c.json({ error: 'You have been signed out. Please sign in again.', code: 'signed_out' }, 401);
  }
  await hydrateStateIfNeeded(c);
  touchSession(c);
  await next();
});

app.route('/api/auth', authRoutes);
app.route('/api/companies', companyRoutes);
app.route('/api/users', userRoutes);
app.route('/api/devices', deviceRoutes);
app.route('/api/device-models', deviceModelRoutes);
app.route('/api/telemetry', telemetryRoutes);
app.route('/api/system', systemRoutes);
app.route('/api/service-desk', serviceDeskRoutes);
app.route('/api', dataRoutes);

export default app;
