import type { NextRequest } from 'next/server';
import { remoteMcpRoute } from '@/src/lib/kernel/remote-mcp-route';

export const POST = (request: NextRequest) => remoteMcpRoute(request, true);
