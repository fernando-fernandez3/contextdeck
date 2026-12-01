import { expect, it } from 'vitest';
import { temporaryNativeAuth } from '../src/native-auth.js';
const now = 1800000000000;
const source = (exp: number) => Buffer.from(JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.synthetic`, id_token: 'synthetic-id', account_id: 'synthetic-account', refresh_token: 'NEVER_COPY_REFRESH', oauth_provenance: { token_endpoint: 'https://example.invalid' } } }));
it('provides independent concurrent non-refreshing access snapshots without changing source state', async () => {
 const original = source(now / 1000 + 3600); const before = Buffer.from(original);
 const copies = await Promise.all(Array.from({ length: 10 }, async () => temporaryNativeAuth(original, 180000, now)));
 for (const copy of copies) {
  expect(JSON.parse(copy.bytes.toString())).toMatchObject({ auth_mode: 'chatgptAuthTokens', tokens: { refresh_token: '' } });
  expect(copy.bytes.toString()).not.toMatch(/NEVER_COPY_REFRESH|token_endpoint|oauth_provenance/);
  copy.bytes.fill(0);
 }
 expect(original.equals(before)).toBe(true);
});
it('fails closed on expired, near-expiry and malformed access tokens before provisioning', () => {
 for (const exp of [now / 1000 - 1, now / 1000 + 200]) expect(() => temporaryNativeAuth(source(exp), 180000, now)).toThrow(/expires/);
 expect(() => temporaryNativeAuth(Buffer.from('{}'), 180000, now)).toThrow(/Invalid/);
 const fresh = source(now / 1000 + 300);
 expect(() => temporaryNativeAuth(fresh, 180000, now + 70000)).toThrow(/expires/);
});
