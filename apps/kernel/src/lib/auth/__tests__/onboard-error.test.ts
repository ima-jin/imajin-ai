import { expect, it } from 'vitest';
import { formatOnboardError } from '../onboard-error';

it('renders code-specific human sentences with body diagnostics', () => {
  expect(formatOnboardError({ code: 'ONBOARD_TOKEN_EXPIRED', correlationId: 'cor_expired' }))
    .toBe('This verification link has expired. Please request a new one. Code: ONBOARD_TOKEN_EXPIRED. Correlation ID: cor_expired.');
});
it('falls back to response diagnostics without stringifying error objects', () => {
  const response = new Response(null, { headers: { 'x-correlation-id': 'cor_header' } });
  expect(formatOnboardError({ error: { secret: 'private' } }, response))
    .toBe('The request could not be completed. Please try again. Code: ONBOARD_REQUEST_FAILED. Correlation ID: cor_header.');
});
it('preserves human API messages for an unknown code and handles missing diagnostics', () => {
  expect(formatOnboardError({ code: 'INVITE_UNAVAILABLE', error: 'This invite is unavailable.' }))
    .toBe('This invite is unavailable. Code: INVITE_UNAVAILABLE. Correlation ID: unavailable.');
});
