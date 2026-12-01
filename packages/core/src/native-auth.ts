import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { SecurityError } from './errors.js';

/** Read from a verified descriptor, never a project-readable link or parent alias. */
export async function readNativeAuth(file: string): Promise<Buffer> {
  if (!path.isAbsolute(file) || await fs.realpath(file) !== file) throw new SecurityError('Unsafe subscription credential source.');
  const handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 65536) throw new SecurityError('Unsafe subscription credential source.');
    const bytes = Buffer.alloc(65537); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await fs.lstat(file);
    if (bytesRead > 65536 || after.ino !== st.ino || after.dev !== st.dev || after.nlink !== 1 || await fs.realpath(file) !== file) { bytes.fill(0); throw new SecurityError('Unsafe subscription credential source.'); }
    const result = Buffer.from(bytes.subarray(0, bytesRead)); bytes.fill(0);
    let auth: any;
    try { auth = JSON.parse(result.toString()); } catch { result.fill(0); throw new SecurityError('Invalid subscription credential document.'); }
    if (!['chatgpt', 'chatgptAuthTokens'].includes(auth.auth_mode) || auth.OPENAI_API_KEY || !auth.tokens) { result.fill(0); throw new SecurityError('ChatGPT subscription credentials are required; API keys are unsupported.'); }
    return result;
  } finally { await handle.close(); }
}

/** Pinned AuthMode::ChatgptAuthTokens loads from auth storage but never performs
 * managed OAuth refresh (manager.rs refresh_token_from_authority_impl). Whitelist
 * access fields only: no refresh credential, endpoint override or login ownership.
 * JWT claims are a lifetime bound, not local authentication or remote attestation. */
export function temporaryNativeAuth(source: Buffer, minimumLifetimeMs: number, now = Date.now()): { bytes: Buffer; expiresAt: number } {
  let auth: any; let claims: any;
  try {
    auth = JSON.parse(source.toString());
    const token = auth.tokens.access_token;
    if (!['chatgpt', 'chatgptAuthTokens'].includes(auth.auth_mode) || auth.OPENAI_API_KEY || typeof token !== 'string' || token.split('.').length !== 3) throw new Error();
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    if (!Number.isSafeInteger(claims.exp) || typeof auth.tokens.id_token !== 'string' || !auth.tokens.id_token || typeof auth.tokens.account_id !== 'string' || !auth.tokens.account_id) throw new Error();
  } catch { throw new SecurityError('Invalid ChatGPT access credential or expiry.'); }
  const expiresAt = claims.exp * 1000;
  if (!Number.isFinite(minimumLifetimeMs) || minimumLifetimeMs <= 0 || expiresAt <= now + minimumLifetimeMs + 60_000) throw new SecurityError('ChatGPT access credential expires too soon. Renew it in its dedicated persistent login owner before retrying.');
  return { bytes: Buffer.from(JSON.stringify({ auth_mode: 'chatgptAuthTokens', tokens: { access_token: auth.tokens.access_token, id_token: auth.tokens.id_token, account_id: auth.tokens.account_id, refresh_token: '' }, last_refresh: new Date(now).toISOString() })), expiresAt };
}
