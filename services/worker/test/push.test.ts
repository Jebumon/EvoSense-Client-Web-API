import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, isExpoPushToken, staleTokens } from '../src/services/pushService';

test('accepts Expo push tokens and rejects anything else', () => {
  assert.equal(isExpoPushToken('ExponentPushToken[abc123]'), true);
  assert.equal(isExpoPushToken('ExpoPushToken[abc123]'), true);
  assert.equal(isExpoPushToken('fcm:raw-token'), false);
  assert.equal(isExpoPushToken('ExponentPushToken[]'), false);
  assert.equal(isExpoPushToken(undefined), false);
});

test('builds one high-priority alert message per token', () => {
  const msgs = buildMessages(['ExponentPushToken[a]', 'ExponentPushToken[b]'], { title: 'Ignition on', body: 'Van 1 started', data: { screen: 'notifications' } });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].to, 'ExponentPushToken[b]');
  assert.equal(msgs[0].channelId, 'alerts');
  assert.equal(msgs[0].priority, 'high');
  assert.equal(msgs[0].sound, 'default');
});

test('marks only DeviceNotRegistered tokens for removal, in matching positions', () => {
  const tokens = ['ExponentPushToken[a]', 'ExponentPushToken[b]', 'ExponentPushToken[c]'];
  const tickets = [
    { status: 'ok' as const },
    { status: 'error' as const, details: { error: 'DeviceNotRegistered' } },
    { status: 'error' as const, details: { error: 'MessageRateExceeded' } },
  ];
  assert.deepEqual(staleTokens(tokens, tickets), ['ExponentPushToken[b]']);
});
