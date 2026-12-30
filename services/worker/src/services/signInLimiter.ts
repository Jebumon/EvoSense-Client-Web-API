import { isLocalAddress } from './presenceService';

/**
 * Limits password guessing. Counted in memory, for this one server process; a restart starts afresh.
 * The strictest limit is per account and address, so a stranger's guesses don't lock out the real user;
 * the wider ones catch guessing across many accounts or from many addresses.
 */
const WINDOW_MS = 15 * 60_000;
const LIMITS = { pair: 5, address: 50, account: 100 };
const MAX_KEYS = 50_000;

type Counter = { count: number; resetAt: number };
const counters = new Map<string, Counter>();

/** One IPv6 customer owns a whole /64, so that counts as one address. */
function network(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':');
}

const accountKey = (email: string) => email.trim().toLowerCase().slice(0, 190);

function limitsFor(email: string, ip: string | null): Array<[key: string, max: number]> {
  const account = accountKey(email);
  const address = ip ? network(ip) : 'unknown';
  const keys: Array<[string, number]> = [[`pair|${account}|${address}`, LIMITS.pair], [`account|${account}`, LIMITS.account]];
  // A private address is our own proxy not passing on who is calling: everyone would share one limit.
  if (ip && !isLocalAddress(ip)) keys.push([`address|${address}`, LIMITS.address]);
  return keys;
}

function makeRoom(now: number) {
  if (counters.size < MAX_KEYS) return;
  for (const [key, counter] of counters) if (counter.resetAt <= now) counters.delete(key);
  for (const key of counters.keys()) {
    if (counters.size < MAX_KEYS) break;
    counters.delete(key);
  }
}

/**
 * Counts one attempt before the password is checked, so attempts sent together cannot slip past.
 * Returns 0 when it may go ahead, otherwise the seconds to wait.
 */
export function takeAttempt(email: string, ip: string | null, now = Date.now()): number {
  const limits = limitsFor(email, ip);
  let waitMs = 0;
  for (const [key, max] of limits) {
    const counter = counters.get(key);
    if (counter && counter.resetAt > now && counter.count >= max) waitMs = Math.max(waitMs, counter.resetAt - now);
  }
  if (waitMs > 0) return Math.ceil(waitMs / 1000);
  makeRoom(now);
  for (const [key] of limits) {
    const counter = counters.get(key);
    if (counter && counter.resetAt > now) counter.count += 1;
    else counters.set(key, { count: 1, resetAt: now + WINDOW_MS });
  }
  return 0;
}

/** The password was right: forget this pair's mistakes, and don't count this attempt against the wider limits. */
export function attemptSucceeded(email: string, ip: string | null): void {
  for (const [key] of limitsFor(email, ip)) {
    const counter = counters.get(key);
    if (!counter) continue;
    if (key.startsWith('pair|') || counter.count <= 1) counters.delete(key);
    else counter.count -= 1;
  }
}

/** A new password was set for this account: let its user in straight away. */
export function clearAttempts(email: string): void {
  const account = accountKey(email);
  for (const key of counters.keys()) if (key === `account|${account}` || key.startsWith(`pair|${account}|`)) counters.delete(key);
}

export const resetLimiter = () => counters.clear();
