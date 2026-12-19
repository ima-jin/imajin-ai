import type { NextRequest } from 'next/server';
import { remoteMcpRoute } from '@/src/lib/kernel/remote-mcp-route';

export const GET = (request: NextRequest) => remoteMcpRoute(request);
export const POST = (request: NextRequest) => remoteMcpRoute(request);
