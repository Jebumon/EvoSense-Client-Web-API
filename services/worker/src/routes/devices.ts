import { Hono } from 'hono';
import { getDevicesController, getDeviceController, createDeviceController, updateDeviceController, deleteDeviceController, getDeviceEventsController, getDeviceTripsController, getDeviceActivityController, getDeviceReportsController, getDeviceCommandsController, createDeviceCommandController, cancelDeviceCommandController, assignDeviceCompanyController, updateDeviceSettingsController } from '../controllers/deviceController';
import { requireRole } from '../middleware/auth';
import { createOrderController, setDevicePlanController } from '../controllers/planController';

const devicesApp = new Hono();

devicesApp.get('/', requireRole(['admin', 'manager', 'operator', 'viewer']), getDevicesController);
devicesApp.get('/:id', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceController);
devicesApp.get('/:id/trips', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceTripsController);
devicesApp.get('/:id/reports', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceReportsController);
devicesApp.get('/:id/activity', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceActivityController);
devicesApp.get('/:id/events', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceEventsController);
devicesApp.get('/:id/commands', requireRole(['admin', 'manager', 'operator', 'viewer']), getDeviceCommandsController);
devicesApp.post('/:id/commands', requireRole(['admin', 'manager', 'operator', 'viewer']), createDeviceCommandController);
devicesApp.post('/:id/commands/:commandId/cancel', requireRole(['admin', 'manager', 'operator', 'viewer']), cancelDeviceCommandController);
devicesApp.post('/:id/assign', requireRole(['admin', 'manager', 'operator', 'viewer']), assignDeviceCompanyController);
devicesApp.post('/', requireRole(['admin', 'manager', 'operator', 'viewer']), createDeviceController);
devicesApp.put('/:id/plan', requireRole(['admin', 'manager', 'operator', 'viewer']), setDevicePlanController);
devicesApp.post('/:id/plan/orders', requireRole(['admin', 'manager', 'operator', 'viewer']), createOrderController);
devicesApp.put('/:id/settings', requireRole(['admin', 'manager', 'operator', 'viewer']), updateDeviceSettingsController);
devicesApp.put('/:id', requireRole(['admin', 'manager', 'operator', 'viewer']), updateDeviceController);
devicesApp.delete('/:id', requireRole(['admin', 'manager', 'operator', 'viewer']), deleteDeviceController);

export default devicesApp;
