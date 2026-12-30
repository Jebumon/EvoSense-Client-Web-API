import { Hono } from 'hono';
import { createDeviceModelController, deleteDeviceModelController, getDeviceModelImageController, getDeviceModelsController, setDeviceModelImageController, setModelAcceptanceController, updateDeviceModelController } from '../controllers/deviceModelController';

// Each controller checks its models.* permission from the permission matrix.
const deviceModelsApp = new Hono();

deviceModelsApp.get('/', getDeviceModelsController);
deviceModelsApp.get('/images/:id', getDeviceModelImageController);
deviceModelsApp.post('/', createDeviceModelController);
deviceModelsApp.put('/acceptance', setModelAcceptanceController);
deviceModelsApp.put('/:id', updateDeviceModelController);
deviceModelsApp.put('/:id/image', setDeviceModelImageController);
deviceModelsApp.delete('/:id', deleteDeviceModelController);

export default deviceModelsApp;
