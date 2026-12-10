import { Hono } from 'hono';
import { requireRole } from '../middleware/auth';
import { createDriverController, deleteDriverController } from '../controllers/driverController';
import { getAlertsController, getAssetsController, createAssetController, setAssetDeviceController, deleteAssetController, updateAssetController, getDriversController, getEventsController, getOverviewController } from '../controllers/readController';

const dataApp = new Hono();
const permittedRoles = ['admin', 'manager', 'operator', 'viewer'] as const;

dataApp.get('/overview', requireRole([...permittedRoles]), getOverviewController);
dataApp.get('/drivers', requireRole([...permittedRoles]), getDriversController);
dataApp.post('/drivers', requireRole([...permittedRoles]), createDriverController);
dataApp.delete('/drivers/:id', requireRole([...permittedRoles]), deleteDriverController);
dataApp.get('/assets', requireRole([...permittedRoles]), getAssetsController);
dataApp.post('/assets', requireRole([...permittedRoles]), createAssetController);
dataApp.put('/assets/:id', requireRole([...permittedRoles]), updateAssetController);
dataApp.put('/assets/:id/device', requireRole([...permittedRoles]), setAssetDeviceController);
dataApp.delete('/assets/:id', requireRole([...permittedRoles]), deleteAssetController);
dataApp.get('/alerts', requireRole([...permittedRoles]), getAlertsController);
dataApp.get('/events', requireRole([...permittedRoles]), getEventsController);

export default dataApp;
