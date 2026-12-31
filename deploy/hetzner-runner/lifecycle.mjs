import { randomBytes } from 'node:crypto';
import { renderCloudInit } from './cloud-init.mjs';

export function managedServer(server, config) {
  return Number.isSafeInteger(server.id) && server.id > 0
    && server.labels?.['imajin-ci'] === 'ephemeral' && server.labels?.owner === config.owner
    && new RegExp(`^${config.prefix}[a-f0-9]{16}$`).test(server.name);
}

export function managedRunner(runner, config) {
  return Number.isSafeInteger(runner.id) && runner.id > 0
    && new RegExp(`^${config.prefix}[a-f0-9]{16}$`).test(runner.name)
    && runner.labels?.some(label => label.name === config.label);
}

/** Hour-rounded compute + IPv4 estimate, not an invoice; egress is excluded. */
export function estimatedCost(created, deleted, hourly) {
  const seconds = Math.max(0, (deleted - Date.parse(created)) / 1000);
  if (!Number.isFinite(seconds) || !Number.isFinite(hourly) || hourly <= 0) throw new Error('Cost metadata unavailable');
  return { currency: 'EUR', billedHours: Math.max(1, Math.ceil(seconds / 3600)),
    estimatedEur: Number((Math.max(1, Math.ceil(seconds / 3600)) * hourly).toFixed(6)),
    rateEurPerHour: hourly, excludes: 'egress; monthly cap not applied' };
}

/** Audit methods must persist before returning; production uses an append-only signed journal. */
export function controller(config, { cloud, github, audit, delivery, now = Date.now, id = () => randomBytes(8).toString('hex') }) {
  const record = (event, fields) => audit.append({ event, at: now(), ownerDid: config.ownerDid, ...fields });
  async function inventory(tolerateGitHubFailure = false) {
    const servers = (await cloud.list(config.owner)).filter(server => managedServer(server, config));
    try {
      const runners = (await github.list()).filter(runner => managedRunner(runner, config));
      return { servers, runners, githubAvailable: true };
    } catch {
      if (!tolerateGitHubFailure) throw new Error('Runner inventory unavailable');
      return { servers, runners: [], githubAvailable: false };
    }
  }
  async function cleanup(server, runner, reason) {
    let failed = false;
    // Deregistration cannot prevent deletion after a provider refusal (or busy 422).
    if (runner) {
      try {
        await github.remove(runner.id);
        await record('runner.deregistered', { runnerId: runner.id, name: runner.name });
      } catch {
        failed = true;
        await record('runner.cleanup-pending', { runnerId: runner.id, name: runner.name }).catch(() => { failed = true; });
      }
    }
    if (server) {
      try {
        await cloud.remove(server.id);
        const hourly = Number(server.labels.hourly) / 1_000_000;
        await record('vm.deleted', { serverId: server.id, name: server.name, reason,
          cost: estimatedCost(server.created, now(), hourly) });
      } catch {
        failed = true;
        await record('vm.cleanup-pending', { serverId: server.id, name: server.name }).catch(() => { failed = true; });
      }
    }
    if (failed) throw new Error('Cleanup incomplete; retry down or reap');
  }
  async function reapServer(server, runner, events, githubAvailable) {
    const age = now() - Date.parse(server.created);
    if (!Number.isFinite(age) || age < 0) throw new Error('Invalid server creation time');
    if (!githubAvailable) {
      if (age >= config.maxSeconds * 1000) await cleanup(server, null, 'maximum-lifetime');
      return;
    }
    const observations = events.filter(item => item.name === server.name && ['runner.idle', 'runner.busy'].includes(item.event));
    const last = observations.at(-1);
    const busy = runner?.busy === true;
    const idleSince = last?.event === 'runner.idle' ? last.at : now();
    const event = busy ? 'runner.busy' : 'runner.idle';
    if (last?.event !== event) await record(event, { name: server.name, serverId: server.id });
    const deadline = age >= config.maxSeconds * 1000;
    const idle = !busy && age >= config.bootSeconds * 1000 && now() - idleSince >= config.idleSeconds * 1000;
    if (deadline || idle) await cleanup(server, runner, deadline ? 'maximum-lifetime' : 'idle-ttl');
  }
  return {
    async up(count = 1) {
      if (!Number.isSafeInteger(count) || count < 1 || count > 5) throw new Error('Count must be 1–5');
      // This check precedes credentials, JIT registration and ALL cloud spend.
      await delivery.assertReady();
      const hourly = await cloud.price(config);
      const archive = await delivery.archive();
      const created = [];
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: count }, async () => {
          const name = `${config.prefix}${id()}`;
          if (!new RegExp(`^${config.prefix}[a-f0-9]{16}$`).test(name)) throw new Error('Invalid run identifier');
          const pending = { name };
          created.push(pending);
          const boot = await delivery.prepare(name);
          const userData = renderCloudInit(config, archive, boot);
          await record('vm.requested', { name, hourly });
          pending.server = await cloud.create({
            name, server_type: config.serverType, location: config.location, image: 'ubuntu-24.04',
            start_after_create: true, automount: false,
            public_net: { enable_ipv4: true, enable_ipv6: true },
            labels: { 'imajin-ci': 'ephemeral', owner: config.owner, hourly: String(Math.ceil(hourly * 1_000_000)) },
            user_data: userData,
          });
          await record('vm.created', { name, serverId: pending.server.id });
          const jit = await github.jit(name);
          pending.runner = { id: jit.id, name };
          try {
            // Integration must seal to THIS claimed box, with expiry and one deferred ack.
            await delivery.grant({ server: pending.server, name, value: jit.value,
              ownerDid: config.ownerDid, purpose: 'ci.hetzner.jit', expiresAt: now() + config.bootSeconds * 1000 });
          } finally { jit.value = undefined; }
          await record('runner.granted', { name, runnerId: jit.id, serverId: pending.server.id });
        }));
        if (outcomes.some(item => item.status === 'rejected')) throw new Error('Runner provisioning refused');
        return { created: created.map(item => ({ name: item.name, serverId: item.server.id, runnerId: item.runner.id })) };
      } catch {
        const outcomes = await Promise.allSettled(created.map(item => cleanup(item.server, item.runner, 'rollback')));
        await delivery.reconcile((await cloud.list(config.owner)).map(item => item.name));
        if (outcomes.some(item => item.status === 'rejected')) throw new Error('Runner up failed; cleanup pending, run down');
        throw new Error('Runner up failed; known resources removed, run status to check ambiguous creates');
      }
    },
    async status() {
      const { servers, runners } = await inventory();
      return { enabled: true,
        servers: servers.map(server => ({ id: server.id, name: server.name, status: server.status, created: server.created,
          cost: estimatedCost(server.created, now(), Number(server.labels.hourly) / 1_000_000),
          runner: runners.filter(item => item.name === server.name).map(item => ({ id: item.id, busy: item.busy, status: item.status })) })),
        orphanRunners: runners.filter(runner => !servers.some(server => server.name === runner.name)).map(item => ({ id: item.id, name: item.name })) };
    },
    async down() {
      const { servers, runners, githubAvailable } = await inventory(true);
      const outcomes = await Promise.allSettled([
        ...servers.map(server => cleanup(server, runners.find(item => item.name === server.name), 'operator')),
        ...runners.filter(runner => !servers.some(server => server.name === runner.name)).map(runner => cleanup(null, runner, 'orphan')),
      ]);
      await delivery.reconcile((await cloud.list(config.owner)).map(item => item.name));
      if (!githubAvailable || outcomes.some(item => item.status === 'rejected')) throw new Error('Cleanup incomplete; retry down');
      return { remaining: 0 };
    },
    async reap() {
      const { servers, runners, githubAvailable } = await inventory(true);
      const events = await audit.read();
      const failures = [];
      for (const server of servers) {
        const runner = runners.find(item => item.name === server.name);
        try { await reapServer(server, runner, events, githubAvailable); }
        catch { failures.push(server.id); }
      }
      for (const runner of runners.filter(item => !servers.some(server => server.name === item.name))) {
        try { await cleanup(null, runner, 'orphan'); } catch { failures.push(runner.id); }
      }
      await delivery.reconcile((await cloud.list(config.owner)).map(item => item.name));
      if (!githubAvailable || failures.length) throw new Error('Reap incomplete; retry reap or down');
      return { checked: servers.length };
    },
  };
}
