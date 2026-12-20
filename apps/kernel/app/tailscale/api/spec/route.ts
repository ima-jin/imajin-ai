import { NextResponse } from 'next/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const dynamic = 'force-dynamic';

export function GET() {
  return new NextResponse(readFileSync(join(process.cwd(), 'api-spec/tailscale.yaml'), 'utf8'), {
    headers: { 'Content-Type': 'text/yaml' },
  });
}
