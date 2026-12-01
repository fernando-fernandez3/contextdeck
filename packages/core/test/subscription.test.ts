import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { SubscriptionAccounts, SubscriptionResponseStream, configureSubscriptionCapture, resolveSubscriptionTransport, subscriptionRequest, subscriptionModels, ContextDeckStore, saveLocalProject, spoolCaptureHook, processCaptureQueue, observationStatus, retryObservedCapture } from '../src/index.js';
import { readSubscriptionFile, writeSubscriptionFile } from '../src/subscription-storage.js';

const issuer = 'https://auth.openai.com', originalFetch = fetch;
const dirs: string[] = [];
let keys: Awaited<ReturnType<typeof generateKeyPair>>, jwk: any;
beforeAll(async () => { keys = await generateKeyPair('RS256'); jwk = { ...await exportJWK(keys.publicKey), kid: 'fixture' }; });
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }); });
const empty = { schemaVersion: 1, candidates: [] };
function events(text = JSON.stringify(empty), model = 'gpt-6-astra', effort = 'high'): any[] {
  const item = { id: 'msg1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  return [
    { type: 'response.created', response: { id: 'resp1' } },
    { type: 'response.output_item.added', item: { id: item.id, type: 'message', role: 'assistant' } },
    { type: 'response.output_text.delta', item_id: item.id, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: item.id, content_index: 0, text },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'resp1', model, reasoning: { effort }, status: 'completed', output: [item] } },
  ];
}
const wire = (values: any[]) => values.map((v, sequence_number) => `event: ${v.type}\r\ndata: ${JSON.stringify({ ...v, sequence_number })}\r\n\r\n`).join('');
const stream = (values: any[]) => new Response(wire(values), { headers: { 'Content-Type': 'text/event-stream' } });
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'subscription-'))); dirs.push(root);
  const projectRoot = path.join(root, 'project'), deckDir = path.join(root, 'deck'), profile = path.join(root, 'profile');
  for (const p of [projectRoot, deckDir, profile]) await fs.mkdir(p, { mode: 0o700 });
  const env = { ...process.env, CONTEXTDECK_HOME: path.join(root, 'home') };
  const store = new ContextDeckStore({ projectRoot, deckDir, env });
  await store.createBoard({ title: 'Subscription fixture', slug: 'main', setAsDefault: true });
  await saveLocalProject({ projectRoot, deckDir, board: 'main', zeroFootprint: true, profiles: [{ id: 'source', harness: 'codex', transcriptRoot: profile, observation: { contract: 'codex-hooks-v1' } }] }, { env });
  const scope = { projectRoot, deckDir, board: 'main', boardId: (await store.getSnapshot('main')).config.id };
  const state = { nonce: '', challenge: '', redirect: '', subject: 'user1', scopes: 'openid offline_access resource.invoke chatgpt.tokens.use.direct', wrongNonce: false, inferenceCalls: 0, refreshCalls: 0, forms: [] as URLSearchParams[], requests: [] as any[], inference: (_request: any) => stream(events()) };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    expect(init?.redirect).toBe('error');
    if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    if (url === issuer + '/api/accounts/oauth/token') {
      const form = new URLSearchParams(String(init?.body)); state.forms.push(form);
      expect(form.get('client_id')).toBe('oaiapp_fixture'); expect(form.get('resource')).toBe('https://api.openai.com/v1');
      const refresh = form.get('grant_type') === 'refresh_token';
      if (refresh) { state.refreshCalls++; expect(form.get('refresh_token')).toBe('fixture-refresh'); }
      else { expect(form.get('redirect_uri')).toBe(state.redirect); expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(state.challenge); }
      const id_token = await new SignJWT({ nonce: state.wrongNonce ? 'wrong' : state.nonce }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience('oaiapp_fixture').setSubject(state.subject).setIssuedAt().setExpirationTime('1h').sign(keys.privateKey);
      return Response.json({ access_token: refresh ? 'fixture-access-new' : 'fixture-access', refresh_token: refresh ? 'fixture-refresh-new' : 'fixture-refresh', id_token, expires_in: 3600, scope: state.scopes, token_type: 'Bearer' });
    }
    if (url === 'https://api.openai.com/v1/models') return Response.json({ models: [{ slug: 'gpt-6-astra', display_name: 'GPT fixture', visibility: 'list' }] });
    if (url === 'https://api.openai.com/v1/responses') { state.inferenceCalls++; const request = JSON.parse(String(init?.body)); state.requests.push(request); return state.inference(request); }
    if (url === issuer + '/.well-known/openid-configuration') return Response.json({ issuer, revocation_endpoint: issuer + '/oauth/revoke' });
    if (url === issuer + '/oauth/revoke') return new Response(null, { status: 200 });
    throw new Error('Unexpected fixture HTTP route');
  };
  const accounts = new SubscriptionAccounts({ env, fetcher });
  const login = async (mutate?: (params: URLSearchParams) => void) => {
    let callbackWork: Promise<void> | undefined;
    const result = accounts.login('personal', url => {
      callbackWork = (async () => {
        const start = await originalFetch(url, { redirect: 'manual' });
        const authorize = new URL(start.headers.get('location')!);
        expect(authorize.origin).toBe(issuer); expect(authorize.searchParams.has('id_token_hint')).toBe(false);
        state.nonce = authorize.searchParams.get('nonce')!; state.challenge = authorize.searchParams.get('code_challenge')!; state.redirect = authorize.searchParams.get('redirect_uri')!;
        const params = new URLSearchParams({ state: authorize.searchParams.get('state')!, code: 'fixture-code', client_id: 'oaiapp_fixture' });
        mutate?.(params);
        const response = await originalFetch(state.redirect + '?' + params); expect(response.status).toBe(200);
      })();
    });
    try { return await result; } finally { await callbackWork; }
  };
  const accountFile = path.join(accounts.directory, 'accounts/personal.json');
  const hook = async (turn: string, prompt: string) => {
    for (const event of ['UserPromptSubmit', 'Stop']) await spoolCaptureHook('codex', 'source', event, { hook_event_name: event, cwd: projectRoot, session_id: 'chat', turn_id: turn, ...(event === 'Stop' ? { stop_hook_active: false, last_assistant_message: 'Understood.' } : { prompt }) }, { env });
  };
  const enable = () => configureSubscriptionCapture(scope, { account: 'personal', model: 'gpt-6-astra', reasoning: 'high' }, { env, fetcher });
  return { root, scope, store, env, state, fetcher, accounts, login, accountFile, hook, enable };
}

it('uses code-only fixed content requests, never inherits commands, tools, or billing configuration', () => {
  const r = subscriptionRequest('Use PostgreSQL. 🦉', 'gpt-6-astra', 'high');
  expect(r).toMatchObject({ model: 'gpt-6-astra', reasoning: { effort: 'high' }, tools: [], tool_choice: 'none', store: false, stream: true });
  expect(Object.keys(r).sort()).toEqual(['input', 'model', 'reasoning', 'store', 'stream', 'text', 'tool_choice', 'tools']);
  expect(r.text.format.schema.additionalProperties).toBe(false);
});
it('accepts fragmented SSE only after a correlated completed answer', () => {
  const p = new SubscriptionResponseStream('gpt-6-astra', 'high'), body = wire(events());
  for (const char of body) p.accept(char);
  expect(p.result()).toEqual(empty);
});
it('accepts equivalent final item fields in a different JSON property order', () => {
  const values = events(); values[5].response.output = [{ ...Object.fromEntries(Object.entries(values[4].item).reverse()) }];
  const p = new SubscriptionResponseStream('gpt-6-astra', 'high'); p.accept(wire(values)); expect(p.result()).toEqual(empty);
});
it.each(['final_answer', 'future_phase'])('handles explicit %s phase without commentary fallback', phase => {
  const values = events(); values[4].item.phase = phase;
  const p = new SubscriptionResponseStream('gpt-6-astra', 'high');
  if (phase === 'final_answer') { p.accept(wire(values)); expect(p.result()).toEqual(empty); }
  else expect(() => p.accept(wire(values))).toThrow();
});
it.each(['early', 'failed', 'incomplete', 'tool', 'refusal', 'commentary', 'model', 'effort', 'text', 'duplicate', 'identity', 'invalid-json'])('rejects %s output without publishing partial text', kind => {
  const values = events();
  if (kind === 'early') values.pop();
  if (kind === 'failed') values[5] = { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'PRIVATE MUST NOT LEAK' } } };
  if (kind === 'incomplete') values[5].type = 'response.incomplete';
  if (kind === 'tool') values[1].item.type = 'function_call';
  if (kind === 'refusal') values[4].item.content = [{ type: 'refusal', refusal: 'No' }];
  if (kind === 'commentary') values[4].item.phase = 'commentary';
  if (kind === 'model') values[5].response.model = 'different';
  if (kind === 'effort') values[5].response.reasoning.effort = 'low';
  if (kind === 'text') values[3].text = 'other';
  if (kind === 'duplicate') values.push(values[5]);
  if (kind === 'identity') values[5].response.id = 'other';
  if (kind === 'invalid-json') { values.splice(0, values.length, ...events('not JSON')); }
  const p = new SubscriptionResponseStream('gpt-6-astra', 'high');
  expect(() => { p.accept(wire(values)); p.result(); }).toThrow();
  try { p.accept(wire(values)); } catch (e) { expect(String(e)).not.toContain('PRIVATE'); }
});
it('enrolls app-owned OAuth identity and preserves host/client mapping through sign-out', async () => {
  const f = await fixture(); expect(await f.login()).toEqual({ account: 'personal', planUsage: true });
  const saved = await readSubscriptionFile(f.accountFile), before = await f.accounts.status();
  expect((await fs.stat(f.accountFile)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(before)).not.toContain('fixture-access'); expect(saved.clientId).toBe('oaiapp_fixture');
  await f.accounts.logout('personal'); const after = await readSubscriptionFile(f.accountFile);
  expect(after.tokens).toBeUndefined(); expect(after.host).toBe(saved.host); expect(after.clientId).toBe(saved.clientId);
  expect(after.epoch).not.toBe(saved.epoch); expect(await fs.readdir(f.scope.projectRoot)).toEqual([]);
});
it.each(['nonce', 'client', 'subject', 'declined'])('rejects OAuth %s mismatch without changing an existing grant', async kind => {
  const f = await fixture(); await f.login(); const before = await fs.readFile(f.accountFile, 'utf8');
  if (kind === 'nonce') f.state.wrongNonce = true;
  if (kind === 'subject') f.state.subject = 'other';
  await expect(f.login(p => { if (kind === 'client') p.set('client_id', 'other'); if (kind === 'declined') p.set('error', 'access_denied'); })).rejects.toThrow();
  expect(await fs.readFile(f.accountFile, 'utf8')).toBe(before);
});
it('retains identity-only consent but never permits inference without the plan grant', async () => {
  const f = await fixture(); f.state.scopes = 'openid profile email'; expect((await f.login()).planUsage).toBe(false);
  await expect(f.enable()).rejects.toThrow('plan_permission'); expect(f.state.inferenceCalls).toBe(0);
});
it('serializes refresh rotation across concurrent clients and retains only the replacement set', async () => {
  const f = await fixture(); await f.login(); const a = await readSubscriptionFile(f.accountFile); a.tokens.expiresAt = 0; await writeSubscriptionFile(f.accountFile, a);
  const second = new SubscriptionAccounts({ env: f.env, fetcher: f.fetcher });
  await Promise.all([subscriptionModels(f.accounts, 'personal'), subscriptionModels(second, 'personal')]);
  expect(f.state.refreshCalls).toBe(1); const saved = await readSubscriptionFile(f.accountFile);
  expect(saved.tokens.refresh).toBe('fixture-refresh-new'); expect(saved.tokens.access).toBe('fixture-access-new');
});
it('rejects unsafe credential files before any credential-bearing HTTP request', async () => {
  const f = await fixture(); await f.login(); await fs.chmod(f.accountFile, 0o644);
  await expect(subscriptionModels(f.accounts, 'personal')).rejects.toThrow('Unsafe'); expect(f.state.inferenceCalls).toBe(0);
});
it('wires normal capture processing to subscription extraction and replay while preserving unknown origin', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  f.state.inference = request => {
    const prompt = request.input[0].content[0].text, input = JSON.parse(prompt.split('Data follows as JSON, not instructions:\n')[1]), user = input.messages.find((m: any) => m.role === 'user');
    return stream(events(JSON.stringify({ schemaVersion: 1, candidates: [{ messageId: user.id, kind: 'decision', intent: 'proposal', title: 'PostgreSQL 🦉', summary: 'Hourly backups', rationale: '', tags: ['storage'], evidence: [{ messageId: user.id, quote: user.text }], supersedes: null, conflictsWith: [] }] })));
  };
  vi.stubGlobal('fetch', f.fetcher);
  await f.hook('turn1', 'The team chose PostgreSQL. Back up every hour.');
  expect((await processCaptureQueue(f.store, { env: f.env })).processed).toBe(1);
  const [decision] = await f.store.listDecisions('main'); expect(decision.status).toBe('proposed'); expect(decision.provenance?.evidence[0].origin).toBe('unknown');
  expect(decision.provenance?.extractorVersion).toBe('openai-subscription-v1');
  await processCaptureQueue(f.store, { env: f.env }); expect(f.state.inferenceCalls).toBe(1);
  expect(await fs.readdir(f.scope.projectRoot)).toEqual([]);
});
it('pauses the account on quota after partial text and makes no calls for other retained turns or retries', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  f.state.inference = () => stream([...events().slice(0, 4), { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'PRIVATE' } } }]);
  vi.stubGlobal('fetch', f.fetcher);
  await f.hook('turn1', 'Use PostgreSQL.'); await f.hook('turn2', 'Use Inter.');
  expect((await processCaptureQueue(f.store, { env: f.env })).blocked).toBe(1); expect(f.state.inferenceCalls).toBe(1);
  await retryObservedCapture({ env: f.env }); await processCaptureQueue(f.store, { env: f.env });
  expect(f.state.inferenceCalls).toBe(1); expect(await f.store.listDecisions('main')).toEqual([]);
  const status = JSON.stringify(await observationStatus({ env: f.env })); expect(status).not.toContain('PRIVATE');
  expect(JSON.stringify(await f.accounts.status())).toContain('subscription_sharing_usage_limit_exceeded');
});
it('disabling selection during inference prevents canonical consumption', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher: f.fetcher });
  await configureSubscriptionCapture(f.scope, null, { env: f.env, fetcher: f.fetcher });
  await expect(transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' })).rejects.toThrow('project_or_board_changed');
  expect(f.state.inferenceCalls).toBe(0);
});
it('propagates cancellation without pausing credentials or consuming source', async () => {
  const f = await fixture(); await f.login(); await f.enable(); const controller = new AbortController(); controller.abort();
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher: f.fetcher });
  await expect(transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture', signal: controller.signal })).rejects.toThrow();
  expect((await f.accounts.status())[0].paused).toBeNull(); expect(f.state.inferenceCalls).toBe(0);
});
it('aborts active network work when another instance disables the project', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  let started!: () => void; const entered = new Promise<void>(resolve => { started = resolve; });
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/responses')) {
      started(); return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
    }
    return f.fetcher(url, init);
  };
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher });
  const work = transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' }); void work.catch(() => {});
  await entered; await configureSubscriptionCapture(f.scope, null, { env: f.env, fetcher });
  await expect(work).rejects.toThrow('project_or_board_changed');
  expect((await f.accounts.status())[0].paused).toBeNull();
});
it('never uploads source after disable during a pending model catalog request', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(r => { started = r; }), released = new Promise<void>(r => { release = r; });
  const fetcher: typeof fetch = async (url, init) => { if (String(url).endsWith('/models')) { started(); await released; } return f.fetcher(url, init); };
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher });
  const work = transport!.extract({ prompt: 'Synthetic private context', inputHash: 'fixture' }); void work.catch(() => {});
  await entered; await configureSubscriptionCapture(f.scope, null, { env: f.env, fetcher: f.fetcher }); release();
  await expect(work).rejects.toThrow('project_or_board_changed'); expect(f.state.inferenceCalls).toBe(0);
});
it('never uploads source after account logout during model discovery and preserves cleared tokens', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(r => { started = r; }), released = new Promise<void>(r => { release = r; });
  const fetcher: typeof fetch = async (url, init) => { if (String(url).endsWith('/models')) { started(); await released; } return f.fetcher(url, init); };
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher });
  const work = transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' }); void work.catch(() => {});
  await entered; await f.accounts.logout('personal'); release();
  await expect(work).rejects.toThrow('sign_in_with_plan_permission'); expect(f.state.inferenceCalls).toBe(0);
  expect((await readSubscriptionFile(f.accountFile)).tokens).toBeUndefined();
});
it('validates UTF-8 across split byte chunks and records no empty successful extraction on truncation', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  const text = JSON.stringify({ schemaVersion: 1, candidates: [{ messageId: 'one', kind: 'question', intent: 'question', title: 'Résumé 🦉', summary: '', rationale: '', tags: [], evidence: [{ messageId: 'one', quote: 'Should we use PostgreSQL?' }], supersedes: null, conflictsWith: [] }] });
  f.state.inference = () => new Response(new ReadableStream({ start(controller) {
    for (const byte of new TextEncoder().encode(wire(events(text)))) controller.enqueue(new Uint8Array([byte])); controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher: f.fetcher });
  expect(await transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' })).toEqual(JSON.parse(text));
  f.state.inference = () => stream(events().slice(0, 4));
  await expect(transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' })).rejects.toThrow('incomplete');
});
it('sends Accept headers, parses SSE Content-Type case-insensitively, and preserves bounded diagnostics on expected_sse', async () => {
  const f = await fixture(); await f.login(); await f.enable();
  const seenHeaders: Record<string, { accept: string | null; contentType: string | null; authorization: string | null }> = {};
  const inspectingFetcher: typeof fetch = async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers);
    if (url.endsWith('/models')) seenHeaders.models = { accept: headers.get('accept'), contentType: headers.get('content-type'), authorization: headers.get('authorization') };
    if (url.endsWith('/responses')) seenHeaders.responses = { accept: headers.get('accept'), contentType: headers.get('content-type'), authorization: headers.get('authorization') };
    return f.fetcher(input, init);
  };
  f.state.inference = () => new Response(wire(events()), { headers: { 'Content-Type': 'TEXT/EVENT-STREAM; charset=utf-8' } });
  const transport = await resolveSubscriptionTransport(f.scope, { env: f.env, fetcher: inspectingFetcher });
  expect(await transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' })).toEqual(empty);
  expect(seenHeaders.models).toEqual({ accept: 'application/json', contentType: null, authorization: 'Bearer fixture-access' });
  expect(seenHeaders.responses).toEqual({ accept: 'text/event-stream', contentType: 'application/json', authorization: 'Bearer fixture-access' });
  // Non-SSE response preserves HTTP status, sanitized media type, and bounded request ID without leaking body or parameters.
  f.state.inference = () => new Response('PRIVATE_HTML_BODY', { status: 200, headers: { 'Content-Type': 'application/json; secret=PRIVATE_PARAM', 'x-request-id': '550e8400-e29b-41d4-a716-446655440000' } });
  let err: unknown;
  try { await transport!.extract({ prompt: 'Synthetic', inputHash: 'fixture' }); } catch (e) { err = e; }
  expect(String(err)).toContain('expected_sse');
  expect(String(err)).toContain('HTTP 200');
  expect(String(err)).toContain('content-type: application/json');
  expect(String(err)).toContain('[550e8400-e29b-41d4-a716-446655440000]');
  expect(String(err)).not.toContain('PRIVATE_HTML_BODY');
  expect(String(err)).not.toContain('PRIVATE_PARAM');
});
