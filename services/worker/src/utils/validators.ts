export function validateEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function validatePhone(phone?: string) {
  if (!phone) return true;
  return /^\+?[1-9]\d{1,14}$/.test(phone);
}

export function validateIMEI(imei: string) {
  return /^\d{15}$/.test(imei);
}

/** A number plate as stored: upper case with single spaces. null when it can't be one; '' clears it. */
export function normalizeRegistration(value: unknown): string | null {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, ' ').toUpperCase();
  return text === '' || (text.length <= 20 && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ./-]*$/u.test(text)) ? text : null;
}

/**
 * A VIN as stored: upper case, no spaces or dashes. null when it can't be one; '' clears it.
 * Vehicles built before 1981 and some imports have a shorter chassis number, so 5 to 16 characters pass too.
 */
export function normalizeVin(value: unknown): string | null {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return null;
  const vin = value.replace(/[\s-]/g, '').toUpperCase();
  if (vin === '') return '';
  if (vin.length === 17) return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? vin : null;
  return /^[A-Z0-9]{5,16}$/.test(vin) ? vin : null;
}
