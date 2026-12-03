import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createLogger } from '@imajin/logger';
import type { CorpusEngine } from './engine';
import type { ContinuousSync } from './continuous-sync';
import { loadGitHubWebhookSecret } from './lib/github-webhook-secret';

const log = createLogger('corpus');
const EVENTS = new Set(['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'push']);

export function verifyGitHubSignature(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function githubWebhookRouter(
  engine: CorpusEngine, scheduler: ContinuousSync, loadSecret = loadGitHubWebhookSecret,
): express.Router {
  const router = express.Router();
  router.post('/corpus/webhooks/github', express.raw({ type: 'application/json', limit: '2mb' }), (request, response) => {
    void (async () => {
      const secret = await loadSecret();
      if (!secret) return response.status(503).json({ error: 'GitHub webhook vault grant unavailable' });
      if (!Buffer.isBuffer(request.body) || !verifyGitHubSignature(request.body, request.get('X-Hub-Signature-256'), secret.value)) {
        log.warn({}, 'GitHub webhook rejected: invalid signature');
        return response.status(401).json({ error: 'Invalid GitHub signature' });
      }
      secret.ack?.used('github-webhook-verified');
      if (!EVENTS.has(request.get('X-GitHub-Event') ?? '')) return response.status(202).json({ accepted: true, matched: 0 });
      let payload: { repository?: { full_name?: unknown } };
      try {
        payload = JSON.parse(request.body.toString('utf8'));
      } catch {
        return response.status(400).json({ error: 'Invalid JSON' });
      }
      const repository = payload?.repository?.full_name;
      if (typeof repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) {
        return response.status(400).json({ error: 'repository.full_name required' });
      }
      const sources = engine.listSources().filter(source => source.source.toLowerCase() === `github:${repository.toLowerCase()}`);
      for (const source of sources) void scheduler.enqueue(source, true);
      return response.status(202).json({ accepted: true, matched: sources.length });
    })().catch(() => {
      log.warn({}, 'GitHub webhook unavailable');
      response.status(503).json({ error: 'GitHub webhook unavailable' });
    });
  });
  return router;
}
