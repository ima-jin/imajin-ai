import { NextResponse } from 'next/server';
import { authorizePassthroughAgent, approvedPassthroughRelease } from '@/src/lib/auth/passthrough-release';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ sha: string }> }) {
  const status = await authorizePassthroughAgent(request);
  if (status !== 200) return NextResponse.json({ error: 'Calling provisioned agent credential required' }, { status });
  const { sha } = await params;
  if (!/^[a-f0-9]{40}$/.test(sha)) return NextResponse.json({ error: 'Invalid SHA' }, { status: 400 });
  try {
    const { release, artifact } = await approvedPassthroughRelease();
    if (release.sha !== sha) return NextResponse.json({ error: 'Release is no longer production-approved' }, { status: 409 });
    return new Response(new Uint8Array(artifact), { headers: {
      'Content-Type': 'application/gzip', 'Content-Length': String(artifact.length),
      'Cache-Control': 'no-store', 'X-Artifact-SHA256': release.sha256,
    } });
  } catch {
    return NextResponse.json({ error: 'Production-approved artifact unavailable' }, { status: 503 });
  }
}
