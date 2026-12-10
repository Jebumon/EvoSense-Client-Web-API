import { Hono } from 'hono';
import { getCompaniesController, createCompanyController, deleteCompanyController } from '../controllers/companyController';
import { requireRole } from '../middleware/auth';

const companiesApp = new Hono();

companiesApp.get('/', requireRole(['admin', 'manager', 'operator', 'viewer']), getCompaniesController);
companiesApp.post('/', requireRole(['admin', 'manager', 'operator', 'viewer']), createCompanyController);
companiesApp.delete('/:id', requireRole(['admin', 'manager', 'operator', 'viewer']), deleteCompanyController);

export default companiesApp;
