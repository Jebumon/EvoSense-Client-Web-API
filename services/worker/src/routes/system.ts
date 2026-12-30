import { Hono } from 'hono';
import { getConnectionsController, getDatabaseController, getHealthController, getSessionsController, getSignInsController, signOutSessionController } from '../controllers/systemController';

// Each controller checks system.view or system.manage from the permission matrix.
const systemApp = new Hono();

systemApp.get('/sessions', getSessionsController);
systemApp.post('/sessions/:id/sign-out', signOutSessionController);
systemApp.get('/sign-ins', getSignInsController);
systemApp.get('/health', getHealthController);
systemApp.get('/database', getDatabaseController);
systemApp.get('/connections', getConnectionsController);

export default systemApp;
