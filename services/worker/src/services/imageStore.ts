import type { D1Like } from '../types';
import { ensureFeatureTables, featureFirst, featureRun } from './featureStore';

/**
 * Where pictures are kept: for now in the database. To move to file storage (e.g. an OCI bucket), change only
 * these three functions; the rest of the code knows a picture by its id.
 */
export const MAX_IMAGE_BYTES = 500 * 1024;

/** The real type from the first bytes, whatever the sender claims. SVG is left out on purpose: it can hold scripts. */
function imageType(bytes: Buffer): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** A picture sent as a data URL, or what is wrong with it. */
export function readImage(dataUrl: unknown): { mime: string; bytes: Buffer } | string {
  const base64 = typeof dataUrl === 'string' ? /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)?.[1] : undefined;
  if (!base64) return 'Choose a JPEG, PNG or WebP picture';
  if (base64.length > (MAX_IMAGE_BYTES * 4) / 3 + 4) return `The picture is larger than ${MAX_IMAGE_BYTES / 1024} KB`;
  const bytes = Buffer.from(base64, 'base64');
  const mime = imageType(bytes);
  return mime ? { mime, bytes } : 'Choose a JPEG, PNG or WebP picture';
}

export async function saveImage(db: D1Like, image: { mime: string; bytes: Buffer }): Promise<string | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const id = crypto.randomUUID();
  const result = await featureRun(db, 'INSERT INTO fleet_images (id, mime, data, created_at) VALUES (?, ?, ?, ?)', id, image.mime, image.bytes.toString('base64'), new Date().toISOString());
  return result.affectedRows ? id : null;
}

export async function loadImage(db: D1Like, id: string): Promise<{ mime: string; bytes: Buffer } | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const row = await featureFirst<{ mime: string; data: string }>(db, 'SELECT mime, data FROM fleet_images WHERE id = ?', id);
  return row ? { mime: row.mime, bytes: Buffer.from(row.data, 'base64') } : null;
}

export async function removeImage(db: D1Like, id: string): Promise<void> {
  await featureRun(db, 'DELETE FROM fleet_images WHERE id = ?', id);
}
