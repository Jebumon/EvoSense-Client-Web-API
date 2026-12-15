import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alarmLevel, buildMessages, isExpoPushToken, staleTokens } from '../src/services/pushService';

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
  assert.equal(msgs[0].channelId, 'alert-chime');
  assert.equal(msgs[0].priority, 'high');
  assert.equal(msgs[0].sound, 'alert_chime.wav');
});

test('sends each alert on the channel and with the sound of its level, like the apps', () => {
  const one = (type?: string) => buildMessages(['ExponentPushToken[a]'], { title: 't', body: 'b', type })[0];
  assert.deepEqual([one('ignition_on').channelId, one('ignition_on').sound], ['alert-chime', 'alert_chime.wav']);
  assert.deepEqual([one('tampering').channelId, one('tampering').sound], ['alert-urgent', 'alert_urgent.wav']);
  assert.deepEqual([one('panic').channelId, one('panic').sound], ['alert-critical', 'alert_critical.wav']);
  assert.equal(one(undefined).channelId, 'alert-chime');
  assert.equal(alarmLevel('collision'), 'critical');
  assert.equal(alarmLevel('parked_motion'), 'urgent');
  assert.equal(alarmLevel('geofence_enter'), 'chime');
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
