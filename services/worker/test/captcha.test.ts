import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { captchaProblem, captchaSiteKey } from '../src/services/captchaService';

const on = () => Object.assign(process.env, { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });
const answer = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
const WEB = 'https://app.example.test';
afterEach(() => {
  delete process.env.TURNSTILE_SITE_KEY;
  delete process.env.TURNSTILE_SECRET_KEY;
});

test('off until both keys are set', async () => {
  assert.equal(await captchaProblem(undefined, WEB, null, answer({})), null);
  assert.equal(captchaSiteKey({ TURNSTILE_SITE_KEY: 'site' }), null);
});

test('browsers must pass it; the phone app (no Origin) is not asked', async () => {
  on();
  assert.match(String(await captchaProblem(undefined, WEB, null, answer({ success: true }))), /human/);
  assert.equal(await captchaProblem('t', WEB, '203.0.113.7', answer({ success: true })), null);
  assert.match(String(await captchaProblem('t', WEB, null, answer({ success: false, 'error-codes': ['timeout-or-duplicate'] }))), /expired/);
  assert.equal(await captchaProblem(undefined, undefined, null), null);
});

test('a wrong secret key or Cloudflare being down does not lock everyone out', async () => {
  on();
  assert.equal(await captchaProblem('t', WEB, null, answer({ success: false, 'error-codes': ['invalid-input-secret'] })), null);
  assert.equal(await captchaProblem('t', WEB, null, (async () => { throw new Error('down'); }) as unknown as typeof fetch), null);
});
