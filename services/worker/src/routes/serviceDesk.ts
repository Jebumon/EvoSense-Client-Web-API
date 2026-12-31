import { Hono } from 'hono';
import {
  addTicketNoteController, cancelSubscriptionController, createConsumerController, createConsumerPlanController, createTicketController, deleteConsumerController,
  deleteConsumerPlanController, deleteTicketController, getServiceDeskController, setSubscriptionController, updateConsumerController, updateConsumerPlanController, updateTicketController,
} from '../controllers/serviceDeskController';

// Each controller checks its servicedesk permission from the permission matrix.
const serviceDeskApp = new Hono();

serviceDeskApp.get('/', getServiceDeskController);
serviceDeskApp.post('/consumers', createConsumerController);
serviceDeskApp.put('/consumers/:id', updateConsumerController);
serviceDeskApp.delete('/consumers/:id', deleteConsumerController);
serviceDeskApp.post('/consumers/:id/subscription', setSubscriptionController);
serviceDeskApp.delete('/consumers/:id/subscription', cancelSubscriptionController);
serviceDeskApp.post('/plans', createConsumerPlanController);
serviceDeskApp.put('/plans/:id', updateConsumerPlanController);
serviceDeskApp.delete('/plans/:id', deleteConsumerPlanController);
serviceDeskApp.post('/tickets', createTicketController);
serviceDeskApp.put('/tickets/:id', updateTicketController);
serviceDeskApp.post('/tickets/:id/notes', addTicketNoteController);
serviceDeskApp.delete('/tickets/:id', deleteTicketController);

export default serviceDeskApp;
