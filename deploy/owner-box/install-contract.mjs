/** Fixed-order signed wire grammar shared by the dependency-free box and kernel. */
export function installMessage(input) {
  return JSON.stringify(['imajin.owner-box.install.v1', input.instanceId, input.template,
    input.requestId, input.runId, input.step, input.status, input.at, input.nonce]);
}

export function parseTemplate(value) {
  const match = typeof value === 'string'
    && /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100})@([a-f0-9]{40}):([A-Za-z0-9_./-]{1,256})$/.exec(value);
  if (!match || match[1].split('/').some(part => part.startsWith('-') || part.includes('..'))
    || match[3].split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Template requires owner/repo@full-commit-sha:path');
  }
  return { repo: match[1], ref: match[2], path: match[3] };
}
