import { NextRequest, NextResponse } from "next/server";
import { requireAuth, resolveActingDid } from "@imajin/auth";
import { corsHeaders } from "@/src/lib/kernel/cors";
import { applyGrants } from "../apply-grants";
import { grantDisclosureGate } from "../grant-policy";
import { grantRecipientEntries, RecipientPermissionError, RecipientValidationError } from "../grant-recipients";
import { db, assets } from '@/src/db';
import { eq } from 'drizzle-orm';
import { requireMediaSharePermission } from '../require-media-auth';

export async function getRecipients(request: NextRequest, id: string): Promise<Response> {
  const auth = await requireAuth(request, { service: 'media' });
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const [asset] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
  if (asset?.status !== 'active') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (asset.ownerDid !== resolveActingDid(auth.identity)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { listAccessRecipients } = await import('../access-recipients');
  return NextResponse.json({ recipients: await listAccessRecipients(asset) }, { headers: { 'Cache-Control': 'no-store' } });
}

async function patchRecipients(request: NextRequest, id: string, requesterDid: string, body: Record<string, unknown>) {
  const [asset] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
  if (asset?.status !== 'active') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (asset.ownerDid !== requesterDid) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  try {
    if (body.delivery !== undefined && body.delivery !== 'email' && body.delivery !== 'link') {
      throw new RecipientValidationError('Choose email or copy link');
    }
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000)) {
      throw new RecipientValidationError('Note must be at most 2000 characters');
    }
    const { changeAccessRecipients, listAccessRecipients } = await import('../access-recipients');
    const result = await changeAccessRecipients(asset, requesterDid, body.recipient, body.revoke === true,
      new URL(request.url).origin, {
        delivery: body.delivery === 'link' ? 'link' : 'email',
        note: typeof body.note === 'string' ? body.note : undefined,
      }, () => requireMediaSharePermission(request));
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json({
      recipients: result.recipients, rows: await listAccessRecipients(result.asset),
      fairManifest: result.asset.fairManifest,
    });
  } catch (error) {
    if (error instanceof RecipientPermissionError) return NextResponse.json({ error: error.message, code: error.code }, { status: 403 });
    if (error instanceof RecipientValidationError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'Recipients could not be saved' }, { status: 503 });
  }
}

export async function patchGrants(
  request: NextRequest,
  id: string
): Promise<Response> {
  const cors = corsHeaders(request);

  // 1. Auth
  const authResult = await requireAuth(request, { service: 'media' });
  if ("error" in authResult) {
    return NextResponse.json(
      { error: authResult.error },
      { status: authResult.status, headers: cors }
    );
  }
  const requesterDid = resolveActingDid(authResult.identity);
  const delegationDenied = grantDisclosureGate(authResult.identity, id, cors);
  if (delegationDenied) return delegationDenied;

  // 2. Parse body
  let body: { add?: unknown; remove?: unknown; source?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: cors }
    );
  }

  if (body?.source === 'recipients') return patchRecipients(request, id, requesterDid, body);

  const add = grantRecipientEntries(body?.add);
  const remove = grantRecipientEntries(body?.remove);

  const baseUrl =
    process.env.NEXT_PUBLIC_BASE_URL ||
    process.env.MEDIA_PUBLIC_URL ||
    new URL(request.url).origin;

  // 3–6. Delegate to pure lib (load, auth-check, manifest update, DB write)
  const result = await applyGrants(id, requesterDid, add, remove, baseUrl);
  if (!result.ok) {
    return NextResponse.json({ error: result.message }, { status: result.status, headers: cors });
  }

  return NextResponse.json(result.asset, { status: 200, headers: cors });
}
