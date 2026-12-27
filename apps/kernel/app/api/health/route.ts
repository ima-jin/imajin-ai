import { NextResponse } from 'next/server';
import { getRequiredVaultReadiness } from '@imajin/auth';

import { listOperationalApps, type OperationalApp } from '@/src/lib/kernel/operational-apps';
import { registryAppBaseUrl } from '@/src/lib/apps/public-url';
import { getChainEmitHealth } from '@/src/lib/auth/chain-emit-health';

// #2384: kernel is also master of its own schema (auth/chat/pay/profile/
// etc. all live in kernel-owned schemas, migrations/OWNERSHIP.md), so it
// reports its own migration state via the same shared helpers every other
// app's own /api/health route uses (packages/db/src/health-route.ts) --
// never by reading another service's DB directly. Kernel doesn't use
// createAppHealthHandler itself since its own route also aggregates other
// services, but shares the pieces that do.
import { checkAppMigrations, checkDatabaseLiveness, getDatabasePoolHealth, hasPendingMigrations, isPoolCheckoutStuck, type MigrationStatus } from '@imajin/db';
// #2412: the vault file is per-environment state that can silently go missing
// (a wrong VAULT_PATH once left prod with every sealed secret unresolved while
// this endpoint reported green). Surfaces path / entry count / last-load time
// only — never field names or values. Same audience as the rest of /api/health.
import { getVaultHealth, type VaultHealth } from '@/src/lib/vault/vault-repository';
export const dynamic = 'force-dynamic';

interface ServiceCheck extends OperationalApp {
  status: 'up' | 'down' | 'degraded';
  responseTime: number | null;
  statusCode: number | null;
  error?: string;
  /** Relayed verbatim from the service's own /api/health body, when present (#2384). */
  migrations?: MigrationStatus;
}


// Reads the `migrations` block off a service's own /api/health body, if
// present. Never throws: a non-JSON body or a response with no `migrations`
// field (e.g. a kernel sub-route like "auth" that isn't its own app) is a
// normal "this service doesn't report migrations" case, not a failure.
async function readMigrationsBlock(response: Response): Promise<MigrationStatus | undefined> {
  try {
    const body = await response.json() as { migrations?: MigrationStatus };
    return body.migrations;
  } catch {
    return undefined;
  }
}

/** Only append API paths to known app bases, never to registered deep links. */
function serviceProbeUrl(service: OperationalApp): string {
  if (service.kind === 'core') return service.url;
  const base = registryAppBaseUrl({ slug: service.name, entryUrl: service.url });
  return base ? `${base.replace(/\/$/, '')}/api/health` : service.url;
}
async function checkService(service: OperationalApp): Promise<ServiceCheck> {
  const start = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {

    // GET (not HEAD): the migrations block this route relays (#2384) only
    // exists in the response body, which a HEAD request never returns.
    const response = await fetch(serviceProbeUrl(service), {
      method: 'GET',
      signal: controller.signal,
      redirect: 'manual', // Don't follow redirects — a redirect means the service is alive
      cache: 'no-store',
    });

    const responseTime = Date.now() - start;

    // Any response (including redirects, 401, 403) means the service is up.
    // Only 5xx means degraded.
    const status = response.status >= 500 ? 'degraded' : 'up';
    const migrations = await readMigrationsBlock(response);

    return {
      ...service,
      status,
      responseTime,
      statusCode: response.status,
      migrations,
    };
  } catch (error) {
    const responseTime = Date.now() - start;
    return {
      ...service,
      status: 'down',
      responseTime: responseTime < 10000 ? responseTime : null,
      statusCode: null,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  } finally {
    clearTimeout(timeout);
  }
}

// #2412: an unloadable vault is always degraded; an EMPTY vault is degraded in
// production, where zero sealed entries means every secret resolves to undefined.
function isVaultDegraded(vault: VaultHealth): boolean {
  if (vault.status === 'error') {
    return true;
  }
  return vault.status === 'empty' && process.env.NODE_ENV === 'production';
}

export async function GET(request: Request) {
  // Dedicated alert probe, not process liveness: do not restart away the streak.
  if (request && new URL(request.url).searchParams.get('chain') === '1') {
    const chainEmits = getChainEmitHealth();
    return NextResponse.json({ chainEmits }, { status: chainEmits.status === 'degraded' ? 503 : 200 });
  }
  const requiredVault = getRequiredVaultReadiness();
  // Test this process's actual pool without registry/vault/HTTP fan-out.
  if (request && new URL(request.url).searchParams.get('liveness') === '1') {
    const database = await checkDatabaseLiveness();
    const pool = getDatabasePoolHealth();
    const alive = database && !isPoolCheckoutStuck(pool) && requiredVault.ready;
    return NextResponse.json(
      { status: alive ? 'alive' : 'unavailable', database, pool, requiredVault },
      { status: alive ? 200 : 503 },
    );
  }
  let services: OperationalApp[];
  try {
    services = await listOperationalApps();
  } catch {
    return NextResponse.json({ status: 'degraded', error: 'registry_unavailable', pool: getDatabasePoolHealth() }, { status: 503 });
  }
  const [checks, migrations, vault] = await Promise.all([
    Promise.all(services.map(checkService)),
    checkAppMigrations(),
    getVaultHealth(),
  ]);

  const allUp = checks.every(c => c.status === 'up');
  const anyDown = checks.some(c => c.status === 'down');
  // #2384: degraded if kernel's own schema, or any relayed service's schema, has pending migrations.
  const anyMigrationsPending = hasPendingMigrations(migrations) || checks.some(c => hasPendingMigrations(c.migrations));
  const vaultDegraded = isVaultDegraded(vault);
  const pool = getDatabasePoolHealth();
  const poolStuck = isPoolCheckoutStuck(pool);
  const chainEmits = getChainEmitHealth();

  return NextResponse.json({
    status: (() => { if (anyDown || anyMigrationsPending || vaultDegraded || poolStuck || !requiredVault.ready || chainEmits.status === 'degraded') { return 'degraded'; } if (allUp) { return 'operational'; } return 'degraded'; })(),
    version: process.env.NEXT_PUBLIC_VERSION || '0.0.0',
    build: process.env.NEXT_PUBLIC_BUILD_HASH || 'dev',
    timestamp: new Date().toISOString(),
    migrations,
    vault,
    requiredVault,
    pool,
    chainEmits,
    services: checks,
  }, { status: poolStuck || vaultDegraded || !requiredVault.ready ? 503 : 200 });
}
