import { Hono } from 'hono';
import { requireRole } from '../middleware/auth';
import { createDriverController, deleteDriverController } from '../controllers/driverController';
import { getAlertsController, getAssetsController, createAssetController, setAssetDeviceController, deleteAssetController, updateAssetController, getDriversController, getEventsController, getOverviewController, setAssetOdometerController, getAssetNotificationSettingsController, setAssetNotificationSettingsController } from '../controllers/readController';
import { getGeofencesController, createGeofenceController, updateGeofenceController, deleteGeofenceController } from '../controllers/geofenceController';
import { getNotificationsController, markNotificationsReadController } from '../controllers/notificationController';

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
dataApp.put('/assets/:id/odometer', requireRole([...permittedRoles]), setAssetOdometerController);
dataApp.get('/assets/:id/notification-settings', requireRole([...permittedRoles]), getAssetNotificationSettingsController);
dataApp.put('/assets/:id/notification-settings', requireRole([...permittedRoles]), setAssetNotificationSettingsController);
dataApp.delete('/assets/:id', requireRole([...permittedRoles]), deleteAssetController);
dataApp.get('/geofences', requireRole([...permittedRoles]), getGeofencesController);
dataApp.post('/geofences', requireRole([...permittedRoles]), createGeofenceController);
dataApp.put('/geofences/:id', requireRole([...permittedRoles]), updateGeofenceController);
dataApp.delete('/geofences/:id', requireRole([...permittedRoles]), deleteGeofenceController);
dataApp.get('/notifications', requireRole([...permittedRoles]), getNotificationsController);
dataApp.post('/notifications/read', requireRole([...permittedRoles]), markNotificationsReadController);
dataApp.get('/alerts', requireRole([...permittedRoles]), getAlertsController);
dataApp.get('/events', requireRole([...permittedRoles]), getEventsController);

export default dataApp;
