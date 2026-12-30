import { Hono } from 'hono';
import { captchaController, changePasswordController, loginController, logoutController, meController } from '../controllers/authController';
import { createCors } from '../middleware/cors';

const authApp = new Hono();

authApp.use('*', createCors());
authApp.get('/captcha', captchaController);
authApp.post('/login', loginController);
authApp.get('/me', meController);
authApp.post('/logout', logoutController);
authApp.put('/password', changePasswordController);

export default authApp;
