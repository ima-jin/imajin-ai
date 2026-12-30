import { createHash } from 'node:crypto';
import { URL } from 'node:url';

export const REPOSITORY = 'ima-jin/imajin-ai';
export const BLOCKED = 'Runner up unavailable: owner-approved ephemeral box vault delivery is not integrated (#3785 / #3792); no VM created';
const DID = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]{1,200}$/;

function integer(value, fallback, min, max) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error('Invalid runner numeric configuration');
  return number;
}

export function parseArgs(argv) {
  const [action, ...flags] = argv;
  if (!['up', 'down', 'status', 'reap'].includes(action)) throw new Error('Usage: hetzner-runner up [--count N] | down | status | reap');
  if (flags.length === 0) return { action, count: 1 };
  if (action !== 'up' || flags.length !== 2 || flags[0] !== '--count' || !/^[1-5]$/.test(flags[1])) {
    throw new Error('Only up accepts --count (1–5)');
  }
  return { action, count: Number(flags[1]) };
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid runner configuration');
  const allowed = ['ownerDid', 'authServiceUrl', 'bootstrapPath', 'statePath', 'appId', 'installationId',
    'serverType', 'location', 'idleSeconds', 'bootSeconds', 'maxSeconds', 'maxHourlyEur'];
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new Error('Unknown runner configuration field');
  if (!DID.test(raw.ownerDid) || typeof raw.bootstrapPath !== 'string' || !raw.bootstrapPath.startsWith('/')
    || typeof raw.statePath !== 'string' || !raw.statePath.startsWith('/')) throw new Error('Explicit owner and absolute controller paths required');
  const url = new URL(raw.authServiceUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/auth') throw new Error('HTTPS auth service URL ending in /auth required');
  const serverType = raw.serverType ?? 'ccx33';
  const location = raw.location ?? 'fsn1';
  if (!/^[a-z][a-z0-9]{1,20}$/.test(serverType) || !/^[a-z][a-z0-9]{1,20}$/.test(location)) throw new Error('Invalid Hetzner selectors');
  const config = {
    ...raw, serverType, location, appId: integer(raw.appId, null, 1, Number.MAX_SAFE_INTEGER),
    installationId: integer(raw.installationId, null, 1, Number.MAX_SAFE_INTEGER),
    idleSeconds: integer(raw.idleSeconds, 600, 60, 3600),
    bootSeconds: integer(raw.bootSeconds, 900, 60, 3600),
    maxSeconds: integer(raw.maxSeconds, 21600, 60, 86400),
  };
  if (config.maxSeconds < config.bootSeconds || config.maxSeconds < config.idleSeconds) throw new Error('Maximum lifetime must cover boot and idle TTL');
  if (typeof raw.maxHourlyEur !== 'number' || !Number.isFinite(raw.maxHourlyEur)
    || raw.maxHourlyEur <= 0 || raw.maxHourlyEur > 10) throw new Error('Explicit hourly EUR spend ceiling required (0–10)');
  config.owner = createHash('sha256').update(raw.ownerDid).digest('hex').slice(0, 16);
  config.prefix = `imajin-hz-${config.owner}-`;
  config.label = `imajin-hetzner-${config.owner}`;
  return config;
}
