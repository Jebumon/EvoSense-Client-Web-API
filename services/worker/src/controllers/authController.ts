import type { Context } from 'hono';
import { jsonResponse } from '../utils/response';
import { captchaProblem, captchaSiteKey } from '../services/captchaService';
import { clientIp } from '../services/presenceService';
import { changeOwnPassword, login, getUserFromContext, logout } from '../services/authService';

export const loginController = async (c: Context) => {
  try {
    const body = await c.req.json<{ email?: string; password?: string; captcha?: unknown }>();
    if (typeof body.email !== 'string' || typeof body.password !== 'string' || !body.email || !body.password) return jsonResponse({ error: 'Email and password are required' }, 400);
    const problem = await captchaProblem(body.captcha, c.req.header('origin'), clientIp(c));
    if (problem) return jsonResponse({ error: problem, code: 'captcha' }, 400);
    return await login(c, body.email, body.password);
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }
};

/** GET /api/auth/captcha — the public site key, or null when the check is off. */
export const captchaController = (_c: Context) => jsonResponse({ siteKey: captchaSiteKey() });

export const meController = async (c: Context) => {
  return await getUserFromContext(c);
};

export const changePasswordController = changeOwnPassword;

export const logoutController = async (c: Context) => {
  return await logout(c);
};
