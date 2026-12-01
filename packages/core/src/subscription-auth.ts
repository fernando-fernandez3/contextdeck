import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { resolveContextDeckHome, type ResolveWorkspaceOptions } from './workspace.js';
import { localHash, withLocalProjectLock } from './local-projects.js';
import { SecurityError, ValidationError } from './errors.js';
import { readSubscriptionFile, subscriptionDirectory, writeSubscriptionFile } from './subscription-storage.js';
import { SUBSCRIPTION_ISSUER as ISSUER, SUBSCRIPTION_RESOURCE as RESOURCE, SubscriptionError, subscriptionJson, type SubscriptionFetch } from './subscription-http.js';

const Label = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const secret = z.string().min(1).max(20000);
const TokenSchema = z.object({ access_token: secret, refresh_token: secret, id_token: secret.optional(), token_type: z.string().regex(/^Bearer$/i), expires_in: z.number().int().positive().max(86400), scope: z.string().max(4000), earliest_refresh_at: z.union([z.number(), z.string()]).optional() });
const AccountSchema = z.object({
  version: z.literal(1), label: Label, clientId: z.string().min(1).max(300), subject: z.string().min(1).max(500), host: z.string().uuid(), epoch: z.string().uuid(),
  email: z.string().max(500).optional(), tokens: z.object({ access: secret, refresh: secret, id: secret.optional(), expiresAt: z.number(), earliestRefreshAt: z.number().optional(), scopes: z.array(z.string()).max(30) }).strict().optional(),
  paused: z.string().max(700).optional(),
}).strict();
type Account = z.infer<typeof AccountSchema>;
export type SubscriptionOptions = ResolveWorkspaceOptions & { fetcher?: SubscriptionFetch };
const random = () => randomBytes(32).toString('base64url');
const same = (a: string, b: string) => { const aa = Buffer.from(a), bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb); };
const identity = (account: Account) => localHash(JSON.stringify([ISSUER, account.clientId, account.subject, account.host]));

/** App-owned OAuth only. This never opens Codex/ChatGPT/native auth files or accepts API keys. */
export class SubscriptionAccounts {
  readonly directory: string;
  private readonly fetcher: SubscriptionFetch;
  constructor(readonly options: SubscriptionOptions = {}) {
    this.directory = path.join(resolveContextDeckHome(options), 'subscription');
    this.fetcher = options.fetcher ?? fetch;
  }
  private file(label: string) { Label.parse(label); return path.join(this.directory, 'accounts', label + '.json'); }
  private async read(label: string): Promise<Account> {
    const parsed = AccountSchema.safeParse(await readSubscriptionFile(this.file(label)));
    if (!parsed.success || parsed.data.label !== label) throw new ValidationError('Subscription account is missing or invalid. Run capture subscription login with the selected account label.');
    return parsed.data;
  }
  private save(account: Account) { return writeSubscriptionFile(this.file(account.label), account); }
  private lock<T>(label: string, action: () => Promise<T>) { return withLocalProjectLock(this.file(label), this.options, action); }
  private async host(): Promise<string> {
    const file = path.join(this.directory, 'host.json');
    return withLocalProjectLock(file, this.options, async () => {
      const old = await readSubscriptionFile(file);
      if (old) { const parsed = z.object({ id: z.string().uuid() }).strict().safeParse(old); if (!parsed.success) throw new SecurityError('Invalid subscription host identity.'); return parsed.data.id; }
      const id = randomUUID(); await writeSubscriptionFile(file, { id }); return id;
    });
  }
  async status() {
    const dir = path.join(this.directory, 'accounts'); await subscriptionDirectory(dir);
    const names = (await fs.readdir(dir)).filter(n => /^[A-Za-z0-9_-]{1,80}\.json$/.test(n));
    if (names.length > 100) throw new ValidationError('Too many subscription accounts.');
    return Promise.all(names.map(async n => {
      const a = await this.read(n.slice(0, -5));
      return { account: a.label, identity: identity(a), signedIn: !!a.tokens, planUsage: !!a.tokens?.scopes.includes('chatgpt.tokens.use.direct'), expiresAt: a.tokens?.expiresAt ?? null, paused: a.paused ?? null };
    }));
  }
  async selectedIdentity(label: string): Promise<{ identity: string; epoch: string }> {
    const a = await this.read(label);
    if (!a.tokens || !a.tokens.scopes.includes('chatgpt.tokens.use.direct')) throw new SubscriptionError('account', 'sign_in_with_plan_permission_required');
    if (a.paused) throw new SubscriptionError('account', 'paused');
    return { identity: identity(a), epoch: a.epoch };
  }
  private async validateIdentity(token: string, clientId: string, nonce?: string, signal?: AbortSignal) {
    try {
      const jwks = await subscriptionJson(this.fetcher, ISSUER + '/.well-known/jwks.json', { signal }, 'identity');
      const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), { issuer: ISSUER, audience: clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat', ...(nonce ? ['nonce'] : [])], clockTolerance: 5 });
      if (typeof payload.sub !== 'string' || !payload.sub || (nonce && payload.nonce !== nonce)) throw new Error();
      return { subject: payload.sub, ...(typeof payload.email === 'string' ? { email: payload.email } : {}) };
    } catch { signal?.throwIfAborted(); throw new SubscriptionError('identity', 'invalid_identity_token'); }
  }
  private async exchange(form: URLSearchParams, signal: AbortSignal) {
    const raw = await subscriptionJson(this.fetcher, ISSUER + '/api/accounts/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal }, 'authorization');
    const parsed = TokenSchema.safeParse(raw);
    if (!parsed.success) throw new SubscriptionError('authorization', 'invalid_token_response');
    return parsed.data;
  }
  private tokens(t: z.infer<typeof TokenSchema>, previousId?: string): NonNullable<Account['tokens']> {
    const earliest = typeof t.earliest_refresh_at === 'number' ? t.earliest_refresh_at * 1000 : t.earliest_refresh_at ? Date.parse(t.earliest_refresh_at) : undefined;
    if (earliest !== undefined && !Number.isFinite(earliest)) throw new SubscriptionError('authorization', 'invalid_token_response');
    return { access: t.access_token, refresh: t.refresh_token, ...(t.id_token ?? previousId ? { id: t.id_token ?? previousId } : {}), expiresAt: Date.now() + t.expires_in * 1000, scopes: t.scope.split(/\s+/).filter(Boolean), ...(earliest !== undefined ? { earliestRefreshAt: earliest } : {}) };
  }
  /** One pending attempt per label. Only a short local URL is printed; no token hints. */
  async login(label: string, ready: (localUrl: string) => void, signal?: AbortSignal): Promise<{ account: string; planUsage: boolean }> {
    Label.parse(label); const host = await this.host();
    return this.lock(label, async () => {
      const raw = await readSubscriptionFile(this.file(label));
      const previous = raw ? await this.read(label) : undefined;
      const verifier = random(), state = random(), nonce = random(), startKey = random();
      const deadline = AbortSignal.timeout(5 * 60 * 1000), combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      combined.throwIfAborted();
      let redirect = '', authorize = '', used = false;
      let accept!: (value: URLSearchParams) => void, reject!: (reason: unknown) => void;
      const callback = new Promise<URLSearchParams>((yes, no) => { accept = yes; reject = no; });
      // Attach immediately so cancellation before listen completion is handled.
      void callback.catch(() => {});
      const server = http.createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (req.method !== 'GET' || req.headers.host !== new URL(redirect).host || (req.url?.length ?? 0) > 8192) { res.writeHead(400).end('Invalid callback.'); return; }
        const url = new URL(req.url!, redirect);
        if (url.pathname === '/start/' + startKey) { res.writeHead(302, { Location: authorize }).end(); return; }
        const params = url.searchParams;
        if (used || url.pathname !== '/auth/callback' || params.getAll('state').length !== 1 || !same(params.get('state') ?? '', state)) { res.writeHead(400).end('Invalid or expired sign-in attempt.'); return; }
        used = true; res.end('Sign-in received. Return to ContextDeck to check the result.'); accept(params);
      });
      server.requestTimeout = 5000; server.headersTimeout = 5000;
      const abort = () => reject(new SubscriptionError('authorization', 'cancelled_or_expired'));
      combined.addEventListener('abort', abort, { once: true });
      try {
        await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
        const port = (server.address() as { port: number }).port;
        redirect = `http://127.0.0.1:${port}/auth/callback`;
        const params = new URLSearchParams({ client_id: previous?.clientId ?? 'dynamic_agent_client', ext_agent_host_id: 'urn:uuid:' + host, response_type: 'code', redirect_uri: redirect, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', resource: RESOURCE, state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...(!previous ? { agent_name_hint: 'ContextDeck' } : {}) });
        authorize = ISSUER + '/api/accounts/authorize?' + params;
        combined.throwIfAborted(); ready(`http://127.0.0.1:${port}/start/${startKey}`);
        const result = await callback;
        if (result.has('error')) throw new SubscriptionError('authorization', 'consent_declined');
        const clientId = result.get('client_id') ?? previous?.clientId;
        const code = result.get('code');
        if (result.getAll('code').length !== 1 || result.getAll('client_id').length > 1 || !code || !clientId || !/^[A-Za-z0-9_-]{1,300}$/.test(clientId) || clientId === 'dynamic_agent_client' || (previous && previous.clientId !== clientId)) throw new SubscriptionError('authorization', 'client_or_code_mismatch');
        const t = await this.exchange(new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE }), combined);
        if (!t.id_token) throw new SubscriptionError('identity', 'missing_identity_token');
        const validated = await this.validateIdentity(t.id_token, clientId, nonce, combined);
        if (previous && (previous.subject !== validated.subject || previous.host !== host)) throw new SubscriptionError('identity', 'selected_account_mismatch');
        const account: Account = { version: 1, label, clientId, host, epoch: randomUUID(), ...validated, tokens: this.tokens(t) };
        if (!AccountSchema.safeParse(account).success) throw new SubscriptionError('identity', 'invalid_account');
        combined.throwIfAborted(); await this.save(account);
        return { account: label, planUsage: account.tokens!.scopes.includes('chatgpt.tokens.use.direct') };
      } finally {
        combined.removeEventListener('abort', abort); server.closeAllConnections();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  }
  async resume(label: string) { return this.lock(label, async () => { const a = await this.read(label); delete a.paused; await this.save(a); }); }
  async pause(label: string, error: SubscriptionError, selected?: { identity: string; epoch: string }) { return this.lock(label, async () => {
    const a = await this.read(label);
    if (a.paused || !a.tokens || (selected && (identity(a) !== selected.identity || a.epoch !== selected.epoch))) return;
    a.paused = error.message; await this.save(a);
  }); }
  async assertSelection(label: string, selected: { identity: string; epoch: string }) {
    const current = await this.selectedIdentity(label);
    if (current.identity !== selected.identity || current.epoch !== selected.epoch) throw new SubscriptionError('account', 'selection_changed');
  }
  async withSelection<T>(label: string, selected: { identity: string; epoch: string }, action: () => Promise<T>): Promise<T> {
    return this.lock(label, async () => { await this.assertSelection(label, selected); return action(); });
  }
  /** Tokens remain private to this app's HTTP client and never enter argv or environment. */
  async request(label: string, selected: { identity: string; epoch: string }, endpoint: 'models' | 'responses', init: RequestInit, dispatch?: (send: () => Promise<Response>) => Promise<Response>): Promise<Response> {
    const access = await this.lock(label, async () => {
      let a = await this.read(label); await this.assertSelection(label, selected);
      if (a.tokens!.expiresAt < Date.now() + 60000) {
        if ((a.tokens!.earliestRefreshAt ?? 0) > Date.now()) throw new SubscriptionError('authorization', 'refresh_not_available_yet');
        const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
        try {
          const t = await this.exchange(new URLSearchParams({ grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.tokens!.refresh, resource: RESOURCE }), signal);
          if (t.id_token && (await this.validateIdentity(t.id_token, a.clientId, undefined, signal)).subject !== a.subject) throw new SubscriptionError('identity', 'selected_account_mismatch');
          a = { ...a, tokens: this.tokens(t, a.tokens!.id) }; await this.save(a);
          await this.assertSelection(label, selected);
        } catch (error) {
          init.signal?.throwIfAborted();
          const safe = error instanceof SubscriptionError ? error : new SubscriptionError('authorization', 'refresh_failed');
          if (['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'].includes(safe.code)) delete a.tokens;
          a.paused = safe.message; await this.save(a); throw safe;
        }
      }
      return a.tokens!.access;
    });
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
    if (!headers.has('accept')) headers.set('accept', endpoint === 'responses' ? 'text/event-stream' : 'application/json');
    headers.set('authorization', 'Bearer ' + access);
    const send = () => this.fetcher(RESOURCE + '/' + endpoint, { ...init, redirect: 'error', headers });
    try { return dispatch ? await dispatch(send) : await send(); }
    catch (error) { init.signal?.throwIfAborted(); if (error instanceof SubscriptionError) throw error; throw new SubscriptionError(endpoint, 'network_error'); }
  }
  async logout(label: string): Promise<{ remoteRevocation: boolean }> {
    return this.lock(label, async () => {
      const a = await this.read(label); let remoteRevocation = !a.tokens;
      try {
        if (a.tokens) {
          const signal = AbortSignal.timeout(15000);
          const discovery = await subscriptionJson(this.fetcher, ISSUER + '/.well-known/openid-configuration', { signal }, 'revocation');
          const url = new URL(discovery.revocation_endpoint);
          if (discovery.issuer !== ISSUER || url.origin !== ISSUER || url.username || url.password || url.search || url.hash) throw new Error();
          const response = await this.fetcher(url.toString(), { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: a.tokens.refresh, token_type_hint: 'refresh_token', client_id: a.clientId }).toString(), signal });
          remoteRevocation = response.status === 200; await response.body?.cancel();
        }
      } catch { /* Local sign-out always completes; the receipt reports unconfirmed revocation. */ }
      delete a.tokens; delete a.paused; a.epoch = randomUUID(); await this.save(a);
      return { remoteRevocation };
    });
  }
}
