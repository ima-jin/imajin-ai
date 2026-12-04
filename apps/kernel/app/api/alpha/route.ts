import { NextResponse } from 'next/server';
import { settleFormResponse } from '@imajin/config';
import {
  alphaSubmissionInput, ALPHA_CONFIRMATION,
} from '@/src/lib/alpha/contract';
import { readAlphaBody } from '@/src/lib/alpha/read-body';
import { storeAlphaSubmission } from '@/src/lib/alpha/store';
import { guardPublicForm } from '@/src/lib/public-form-guard';

const HEADERS = { 'Cache-Control': 'no-store' };

/** Public intake only: no session defaults, account creation or public read. */
export async function POST(request: Request) {
  const startedAt = Date.now();

  let body: unknown;
  try {
    body = await readAlphaBody(request);
  } catch {
    return NextResponse.json({ error: 'Invalid or oversized request.' }, { status: 400, headers: HEADERS });
  }
  const parsed = alphaSubmissionInput.safeParse(body);
  if (!parsed.success) return NextResponse.json({
    error: 'Check your name, work email, company, choice and agent description (maximum 1000 characters).',
  }, { status: 400, headers: HEADERS });

  const { name, email, company, intent, purpose } = parsed.data;
  try {
    const status = await guardPublicForm('alpha', parsed.data, email);
    await storeAlphaSubmission({ name, email, company, intent, purpose }, status);
    await settleFormResponse(startedAt);
    if (request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
      return new NextResponse(null, { status: 303, headers: { ...HEADERS, Location: '/alpha?received=1' } });
    }
    return NextResponse.json({ message: ALPHA_CONFIRMATION }, { status: 200, headers: HEADERS });
  } catch {
    // Database exceptions may contain input values. Do not log or return them.
    return NextResponse.json({ error: 'Could not save your request. Please try again later.' }, { status: 503, headers: HEADERS });
  }
}
