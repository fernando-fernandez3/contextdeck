import { ValidationError } from './errors.js';

export const SUBSCRIPTION_ISSUER = 'https://auth.openai.com';
export const SUBSCRIPTION_RESOURCE = 'https://api.openai.com/v1';
export type SubscriptionFetch = typeof fetch;
const codes = new Set(['invalid_grant', 'invalid_client', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused', 'subscription_sharing_user_not_eligible', 'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable', 'subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported', 'subscription_sharing_invalid_user', 'subscription_sharing_user_unavailable', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context']);
/** Only bounded protocol classifications cross into status/logs, never provider text. */
export class SubscriptionError extends ValidationError {
  constructor(readonly stage: string, readonly code: string, readonly status?: number, readonly requestId?: string) {
    super(`ChatGPT subscription ${stage}: ${code}${status ? ` (HTTP ${status})` : ''}${requestId ? ` [${requestId}]` : ''}. Requests paused; inspect capture subscription status and resume explicitly. Usage: https://chatgpt.com/settings/usage`);
  }
}
export function subscriptionFailure(stage: string, value: any, status?: number, requestId?: string | null): SubscriptionError {
  const raw = value?.error?.code ?? (typeof value?.error === 'string' ? value.error : value?.code);
  return new SubscriptionError(stage, codes.has(raw) ? raw : 'request_failed', status, requestId && /^req_[A-Za-z0-9_-]{1,100}$/.test(requestId) ? requestId : undefined);
}
export async function readSubscriptionBody(response: Response, limit = 1024 * 1024): Promise<string> {
  if (!response.body) throw new SubscriptionError('protocol', 'missing_body');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.length;
      if (bytes > limit) throw new SubscriptionError('protocol', 'output_limit');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export async function subscriptionJson(fetcher: SubscriptionFetch, url: string, init: RequestInit, stage: string): Promise<any> {
  try {
    const response = await fetcher(url, { ...init, redirect: 'error' });
    const text = await readSubscriptionBody(response);
    let value: unknown; try { value = JSON.parse(text); } catch { throw new SubscriptionError(stage, 'invalid_json', response.status); }
    if (!response.ok) throw subscriptionFailure(stage, value, response.status, response.headers.get('x-request-id'));
    return value;
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof SubscriptionError) throw error;
    throw new SubscriptionError(stage, 'network_or_protocol_error');
  }
}
