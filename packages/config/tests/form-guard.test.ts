import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FORM_MAX_AGE_MS, FORM_MIN_SUBMIT_MS, issueFormToken, settleFormResponse, verifyFormGuard } from '../src/form-guard';

const secret = randomBytes(32).toString('hex');
const now = 1_800_000_000_000;
afterEach(() => vi.useRealTimers());
async function verify(patch: Record<string, unknown> = {}, overrides = {}) {
  const consumeBurst = vi.fn().mockResolvedValue(true);
  const evidence = { website: '', formToken: await issueFormToken('alpha', secret, now - FORM_MIN_SUBMIT_MS), ...patch };
  const verdict = await verifyFormGuard(evidence, { scope: 'alpha', secret, now, email: ' Person@EXAMPLE.com ', consumeBurst, ...overrides });
  return { verdict, consumeBurst };
}
describe('shared public form guard', () => {
  it('accepts a human at the exact minimum and canonicalizes the quota domain', async () => {
    const { verdict, consumeBurst } = await verify();
    expect(verdict).toBe('ok');
    expect(consumeBurst).toHaveBeenCalledWith('example.com');
  });
  it.each(['bot', null, 1, {}, ['']])('quarantines filled/malformed honeypot %j', async website => {
    const result = await verify({ website });
    expect(result.verdict).toBe('suspected_spam');
    expect(result.consumeBurst).toHaveBeenCalledOnce();
  });
  it.each([undefined, null, '', 'garbage', 'x'.repeat(201), {}, '1.1800000000000.bad.signature'])(
    'quarantines absent or malformed render tokens %j', async formToken => {
      expect((await verify({ formToken })).verdict).toBe('suspected_spam');
    },
  );
  it.each([0, FORM_MIN_SUBMIT_MS - 1, -1000, FORM_MAX_AGE_MS + 1])('quarantines signed token age %s', async age => {
    expect((await verify({ formToken: await issueFormToken('alpha', secret, now - age) })).verdict).toBe('suspected_spam');
  });
  it('accepts the expiry boundary and absent honeypot', async () => {
    expect((await verify({ website: undefined, formToken: await issueFormToken('alpha', secret, now - FORM_MAX_AGE_MS) })).verdict).toBe('ok');
  });
  it('refuses forgery, cross-form replay and a different signing key', async () => {
    const token = await issueFormToken('alpha', secret, now - 5000);
    for (const formToken of [token.replace('.1799999995000.', '.1799999994000.'), token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'),
      await issueFormToken('subscribe', secret, now - 5000),
      await issueFormToken('alpha', randomBytes(32).toString('hex'), now - 5000)]) {
      expect((await verify({ formToken })).verdict).toBe('suspected_spam');
    }
  });
  it('quarantines over-quota attempts and propagates storage failure (never admits)', async () => {
    expect((await verify({}, { consumeBurst: async () => false })).verdict).toBe('suspected_spam');
    await expect(verify({}, { consumeBurst: async () => { throw new Error('offline'); } })).rejects.toThrow('offline');
  });
  it('uses a global/no-email quota and rejects missing signing configuration', async () => {
    const quota = vi.fn().mockResolvedValue(true);
    await verify({}, { email: undefined, consumeBurst: quota });
    expect(quota).toHaveBeenCalledWith('no-email');
    await expect(issueFormToken('alpha', '')).rejects.toThrow('unavailable');
  });
  it('pads fast and slow response paths with the same policy', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let finished = false;
    const wait = settleFormResponse(now).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(252);
    await wait;
    await vi.runAllTimersAsync();
    const slow = settleFormResponse(now - 5000);
    await vi.runAllTimersAsync();
    await slow;
  });
});
