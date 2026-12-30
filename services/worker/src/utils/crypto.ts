import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

/**
 * Passwords are stored as `scrypt$N$r$p$salt$hash`, each with its own salt. scrypt is slow on purpose (about
 * a tenth of a second, 16 MB) and runs outside the main thread, so other requests are not held up.
 *
 * Older accounts had one fast SHA-256 with a shared salt. Those are wrapped as `scrypt-sha256$…` (scrypt over
 * the old hash) without knowing the password, and become plain `scrypt$…` at the next sign-in.
 */
const N = 16_384;
const R = 8;
const P = 5;
const KEY_LENGTH = 32;
const OLD_SALT = 'evosensefleet-demo-salt-2024';

const oldHash = (password: string) => bytesToHex(sha256(password + OLD_SALT));
const isOldHash = (stored: string) => /^[0-9a-f]{64}$/.test(stored);

const derive = (secret: string, salt: Buffer, n: number, r: number, p: number, length: number) =>
  new Promise<Buffer>((resolve, reject) => scrypt(secret, salt, length, { N: n, r, p }, (err, key) => (err ? reject(err) : resolve(key))));

async function encode(kind: 'scrypt' | 'scrypt-sha256', secret: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(secret, salt, N, R, P, KEY_LENGTH);
  return [kind, N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

const sameBytes = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

async function matches(stored: string, password: string | null, old: string): Promise<boolean> {
  if (isOldHash(stored)) return sameBytes(Buffer.from(old), Buffer.from(stored));
  const [kind, n, r, p, salt, key] = stored.split('$');
  if (!key || (kind !== 'scrypt' && kind !== 'scrypt-sha256')) return false;
  const secret = kind === 'scrypt' ? password : old;
  if (secret === null) return false;
  const expected = Buffer.from(key, 'base64');
  return sameBytes(await derive(secret, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p), expected.length), expected);
}

export const hashPassword = (password: string): Promise<string> => encode('scrypt', password);

let nobody: Promise<string> | undefined;

/** Without a stored hash (unknown email) it takes as long and answers false, so timing does not reveal who has an account. */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  if (stored) return matches(stored, password, oldHash(password));
  await matches(await (nobody ??= hashPassword(randomBytes(16).toString('hex'))), password, '');
  return false;
}

/** The stronger form of an old hash, or null when it is not an old one. */
export const wrapOldHash = async (stored: string): Promise<string | null> => (isOldHash(stored) ? encode('scrypt-sha256', stored) : null);

/** Whether to store the password again in today's form after a successful sign-in. */
export const needsRehash = (stored: string) => !stored.startsWith(`scrypt$${N}$${R}$${P}$`);

/** Old hashes of the demo passwords that earlier versions of this code published. */
const PUBLISHED_HASHES = [
  'a62e1e886427ed9da2baddd7cee0411f592a82e5fde97422650e0aad9c45c112',
  '301312182bfcf4f879737e7f03a6e63752e1b823a610c0c6c14da25e4517c5da',
  '5f817eb01938d32f2394fdcd3c0a91d627e1376e23131ac0196f3737f11a70a3',
];

export const isPublishedPassword = (password: string) => PUBLISHED_HASHES.includes(oldHash(password));

/** Whether a stored hash belongs to one of the published demo passwords. */
export async function storesPublishedPassword(stored: string): Promise<boolean> {
  for (const old of PUBLISHED_HASHES) if (await matches(stored, null, old)) return true;
  return false;
}
