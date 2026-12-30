/**
 * "Verify you are human" on the web sign-in page: Cloudflare Turnstile (free). Off until both keys are in `.env`.
 * Only browsers are asked: they always send an Origin header, and the phone app, which cannot show the box, does
 * not. A script can leave the header out too, so the limit on wrong passwords still applies to everyone.
 */
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5_000;

export function captchaSiteKey(env: Record<string, string | undefined> = process.env): string | null {
  return env.TURNSTILE_SECRET_KEY?.trim() ? env.TURNSTILE_SITE_KEY?.trim() || null : null;
}

/** What is wrong, or null when the sign-in may go on. If Cloudflare cannot be reached, people can still sign in. */
export async function captchaProblem(token: unknown, origin: string | undefined, ip: string | null, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!captchaSiteKey() || !origin) return null;
  if (typeof token !== 'string' || !token || token.length > 2048) return 'Please tick "Verify you are human" and try again.';
  try {
    const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY!.trim(), response: token });
    if (ip) body.set('remoteip', ip);
    const response = await fetcher(VERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const result = (await response.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (result.success) return null;
    const codes = result['error-codes'] ?? [];
    if (codes.some((code) => code.endsWith('-input-secret') || code === 'internal-error')) {
      console.error('[captcha] Cloudflare could not check (is TURNSTILE_SECRET_KEY right?); sign-in allowed without it:', codes.join(', '));
      return null;
    }
    return 'The "Verify you are human" check did not pass or has expired. Please try again.';
  } catch (err) {
    console.error('[captcha] Cloudflare could not be reached; sign-in allowed without it:', err instanceof Error ? err.message : err);
    return null;
  }
}
