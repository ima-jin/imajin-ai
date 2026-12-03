const messages: Record<string, string> = {
  ONBOARD_EMAIL_DELIVERY_FAILED: 'We could not send your verification email. Please try again later.',
  ONBOARD_START_FAILED: 'We could not start email verification. Please try again later.',
  ONBOARD_INVALID_EMAIL: 'Please enter a valid email address.',
  ONBOARD_RATE_LIMITED: 'Too many requests. Please wait before requesting another link.',
  ONBOARD_KEY_REQUIRED: 'This account requires your backup key file to sign in.',
  ONBOARD_VERIFY_FAILED: 'We could not verify your email. Please request a new link.',
  ONBOARD_TOKEN_MISSING: 'This link is missing a verification token.',
  ONBOARD_TOKEN_EXPIRED: 'This verification link has expired. Please request a new one.',
  ONBOARD_TOKEN_USED: 'This verification link has already been used.',
};

/** Display safe API diagnostics; never stringify an arbitrary provider error object. */
export function formatOnboardError(body: { code?: unknown; error?: unknown; correlationId?: unknown }, response?: Response): string {
  const code = typeof body.code === 'string' ? body.code : 'ONBOARD_REQUEST_FAILED';
  const sentence = messages[code] ?? (typeof body.error === 'string' ? body.error : 'The request could not be completed. Please try again.');
  const correlationId = typeof body.correlationId === 'string' ? body.correlationId : response?.headers?.get('x-correlation-id');
  return `${sentence} Code: ${code}. Correlation ID: ${correlationId || 'unavailable'}.`;
}
