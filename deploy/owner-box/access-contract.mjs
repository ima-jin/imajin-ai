export const ACCESS_STEPS = ['ssh-keys', 'tailnet-join', 'ssh-reachable'];
export const TAILNET_FAILURE = 'Tailnet readiness unavailable';

function closed(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== fields.length
    || fields.some(field => !Object.hasOwn(value, field))) throw new Error('Invalid access observation');
}

function tag(value) {
  if (typeof value !== 'string' || !/^tag:[a-z][a-z0-9-]{0,62}$/.test(value)) throw new Error('Invalid access tag');
  return value;
}

/** One suggested grant, never a policy write or a claim that a local probe proves ingress. */
export function sshAccessRule(value) {
  return { src: ['autogroup:member'], dst: [tag(value)], ip: ['tcp:22'] };
}

function keyObservation(value) {
  closed(value, ['keyCount', 'fingerprints']);
  if (!Array.isArray(value.fingerprints) || value.fingerprints.length > 1024
    || value.fingerprints.some(item => typeof item !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(item))
    || new Set(value.fingerprints).size !== value.fingerprints.length
    || value.keyCount !== value.fingerprints.length) throw new Error('Invalid SSH key observation');
  return { keyCount: value.keyCount, fingerprints: [...value.fingerprints].sort((a, b) => a.localeCompare(b, 'en')) };
}

/** @returns {{verification: string, reachable: boolean, rule?: ReturnType<typeof sshAccessRule>}} */
function reachabilityObservation(status, value) {
  const fields = status === 'ok' ? ['verification', 'reachable'] : ['verification', 'reachable', 'rule'];
  closed(value, fields);
  if (value.verification !== 'owner-confirmed' || value.reachable !== (status === 'ok')) {
    throw new Error('Invalid SSH reachability observation');
  }
  const result = { verification: 'owner-confirmed', reachable: value.reachable };
  if (status === 'ok') return result;
  closed(value.rule, ['src', 'dst', 'ip']);
  if (!Array.isArray(value.rule.dst) || value.rule.dst.length !== 1) throw new Error('Invalid SSH access rule');
  const rule = sshAccessRule(value.rule.dst[0]);
  if (JSON.stringify(value.rule.src) !== JSON.stringify(rule.src)
    || JSON.stringify(value.rule.ip) !== JSON.stringify(rule.ip)) throw new Error('Invalid SSH access rule');
  return { ...result, rule };
}

/** Detached, deterministic allowlist. No free-text diagnostics or key bodies. */
export function validateAccessObservation(step, status, value) {
  if (!ACCESS_STEPS.includes(step) || !['ok', 'failed'].includes(status)) throw new Error('Invalid access step');
  if (step === 'ssh-keys' && status === 'ok') return keyObservation(value);
  if (step === 'ssh-reachable') return reachabilityObservation(status, value);
  if (status === 'failed') {
    closed(value, ['code']);
    const code = step === 'ssh-keys' ? 'SSH_KEYS_SYNC_FAILED' : TAILNET_FAILURE;
    if (value.code !== code) throw new Error('Invalid access failure code');
    return { code };
  }
  closed(value, ['joined', 'tag']);
  if (value.joined !== true) throw new Error('Invalid tailnet join observation');
  return { joined: true, tag: tag(value.tag) };
}
