import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureRun } from './featureStore';

/**
 * Push notifications to phones, through Expo's push service. Expo forwards them to Google (FCM) with the
 * Firebase key uploaded to the Expo project, so this server needs no Firebase SDK.
 *
 * A phone registers its Expo push token after sign-in (POST /api/push-tokens) and removes it on sign-out.
 * When a new notification is stored, every phone token of the user it is for gets a push.
 */

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Expo accepts up to 100 messages per request. */
const CHUNK = 100;
const TOKEN_PATTERN = /^(Exponent|Expo)PushToken\[[^\]\s]+\]$/;
/**
 * How loud an alert is, the same rules as the web and mobile apps (alertSound.ts / alarmLevels.ts):
 * panic and collision → critical (long alarm); power cut, tampering, towing, movement while parked → urgent (alarm);
 * everything else → chime.
 */
type AlarmLevel = 'critical' | 'urgent' | 'chime';
const CRITICAL: ReadonlySet<string> = new Set(['panic', 'collision']);
const URGENT: ReadonlySet<string> = new Set(['power_disconnected', 'tampering', 'towing', 'parked_motion']);
export function alarmLevel(type?: string): AlarmLevel {
  if (type && CRITICAL.has(type)) return 'critical';
  if (type && URGENT.has(type)) return 'urgent';
  return 'chime';
}

/**
 * The phone app's Android channel and bundled sound for each level (see alertNotifier.ts in EvolvFleet-Mobile).
 * Android plays the channel's sound, so the push names the channel; iOS plays the file named in `sound`.
 * This is how the app's own chime and alarm play even when the app is closed.
 */
const LEVEL_TARGET: Record<AlarmLevel, { channelId: string; sound: string }> = {
  chime: { channelId: 'alert-chime', sound: 'alert_chime.wav' },
  urgent: { channelId: 'alert-urgent', sound: 'alert_urgent.wav' },
  critical: { channelId: 'alert-critical', sound: 'alert_critical.wav' },
};

/** `type` is the notification's event type (e.g. 'panic'); it picks the sound. */
export type PushPayload = { title: string; body: string; type?: string; data?: Record<string, string> };
export type ExpoMessage = { to: string; title: string; body: string; data?: Record<string, string>; sound: string; priority: 'high'; channelId: string };
export type ExpoTicket = { status: 'ok' | 'error'; details?: { error?: string } };

export const isExpoPushToken = (token: unknown): token is string => typeof token === 'string' && TOKEN_PATTERN.test(token);

/** One message per token, in the same order as the tokens (Expo's replies come back in that order). */
export function buildMessages(tokens: string[], payload: PushPayload): ExpoMessage[] {
  const { channelId, sound } = LEVEL_TARGET[alarmLevel(payload.type)];
  return tokens.map((to) => ({ to, title: payload.title, body: payload.body, data: payload.data, sound, priority: 'high', channelId }));
}

/** Tokens Expo says no longer belong to an app install (uninstalled, or notifications turned off). Those should be removed. */
export function staleTokens(tokens: string[], tickets: ExpoTicket[]): string[] {
  return tokens.filter((_, i) => tickets[i]?.status === 'error' && tickets[i]?.details?.error === 'DeviceNotRegistered');
}

export async function registerPushToken(db: D1Like, userId: string, token: string, platform: string): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  // One phone, one owner: if the token was used by someone else on this phone, it now belongs to the new user.
  const result = await featureRun(
    db,
    'INSERT INTO fleet_push_tokens (token, user_id, platform, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), platform = VALUES(platform), updated_at = VALUES(updated_at)',
    token,
    userId,
    platform.slice(0, 16),
    new Date().toISOString(),
  );
  return typeof result.affectedRows === 'number';
}

export async function removePushToken(db: D1Like, userId: string, token: string): Promise<void> {
  if (!(await ensureFeatureTables(db))) return;
  await featureRun(db, 'DELETE FROM fleet_push_tokens WHERE token = ? AND user_id = ?', token, userId);
}

async function tokensFor(db: D1Like, userId: string): Promise<string[]> {
  const rows = await featureAll<{ token: string }>(db, 'SELECT token FROM fleet_push_tokens WHERE user_id = ?', userId);
  return rows.map((r) => r.token).filter(isExpoPushToken);
}

/** Sends one notification to every phone of the user. Never throws: a failed push must not stop the alert from being stored. */
export async function pushToUser(db: D1Like, userId: string, payload: PushPayload): Promise<void> {
  try {
    const tokens = await tokensFor(db, userId);
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const batch = tokens.slice(i, i + CHUNK);
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
      const response = await fetch(EXPO_PUSH_URL, { method: 'POST', headers, body: JSON.stringify(buildMessages(batch, payload)) });
      if (!response.ok) {
        console.error('[push] Expo returned', response.status);
        continue;
      }
      const body = (await response.json().catch(() => null)) as { data?: ExpoTicket[] } | null;
      for (const token of staleTokens(batch, body?.data ?? [])) await removePushToken(db, userId, token);
    }
  } catch (err) {
    console.error('[push] could not send:', err instanceof Error ? err.message : err);
  }
}
