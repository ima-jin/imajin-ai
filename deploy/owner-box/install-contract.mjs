import { ACCESS_STEPS, validateAccessObservation } from './access-contract.mjs';

/** Fixed-order signed wire grammar shared by the dependency-free box and kernel. */
export function installMessage(input) {
  const tuple = [input.instanceId, input.template, input.requestId, input.runId,
    input.step, input.status, input.at, input.nonce];
  if (Object.hasOwn(input, 'observation')) {
    if (Object.hasOwn(input, 'steps')) throw new Error('Observation cannot declare steps');
    return JSON.stringify(['imajin.owner-box.install.v3', ...tuple,
      validateAccessObservation(input.step, input.status, input.observation)]);
  }
  if (!Object.hasOwn(input, 'steps')) return JSON.stringify(['imajin.owner-box.install.v1', ...tuple]);
  // Fixed property order survives JSONB storage/reordered object keys.
  return JSON.stringify(['imajin.owner-box.install.v2', ...tuple,
    validateSteps({ version: 1, steps: input.steps })]);
}

/**
 * @typedef {{kind: 'step-status', step: string, maxAgeSeconds: number} | {kind: 'owner-tailnet-ssh', maxAgeSeconds: 150}} StepCheck
 * @typedef {{href: string, action?: never} | {action: string, href?: never}} StepFix
 * @typedef {{name: string, label?: string, check?: StepCheck, fix?: StepFix, who?: string}} InstallStep
 */

function object(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !fields.includes(key))) throw new Error('Invalid install metadata fields');
  return value;
}

function hasControl(value) {
  return Array.from(value).some(char => char.codePointAt(0) < 32 || char.codePointAt(0) === 127);
}

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
    || hasControl(value)) throw new Error('Invalid install metadata text');
  return value;
}

function stepName(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)
    || ['fetch', 'render', 'install', ...ACCESS_STEPS].includes(value)) throw new Error('Invalid install step');
  return value;
}

/** Navigation only; never a script, credential URL, or protocol-relative URL. */
function fixHref(value) {
  text(value, 512);
  const decoded = decodeURIComponent(value);
  if (/[\s\\]/u.test(decoded) || hasControl(decoded)) throw new Error('Invalid install fix href');
  const local = decoded.startsWith('/') && !decoded.startsWith('//');
  if (!local && !value.startsWith('https://')) throw new Error('Invalid install fix href');
  const url = new globalThis.URL(value, 'https://kernel.invalid');
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid install fix href');
  return value;
}

/** @returns {StepFix} */
function stepFix(value) {
  const fix = object(value, ['href', 'action']);
  if (Object.keys(fix).length !== 1) throw new Error('Install fix requires href or action');
  if (Object.hasOwn(fix, 'href')) return { href: fixHref(fix.href) };
  const action = text(fix.action, 100);
  if (!/^[a-z][a-z0-9]*(?:[.:-][a-z0-9]+)*$/.test(action)) throw new Error('Invalid install fix action');
  return { action };
}

/** @returns {StepCheck} */
function stepCheck(value) {
  const check = object(value, ['kind', 'step', 'maxAgeSeconds']);
  if (check.kind === 'owner-tailnet-ssh') {
    object(value, ['kind', 'maxAgeSeconds']);
    if (check.maxAgeSeconds !== 150) throw new Error('Invalid tailnet check freshness');
    return { kind: 'owner-tailnet-ssh', maxAgeSeconds: 150 };
  }
  if (check.kind !== 'step-status' || !Number.isInteger(check.maxAgeSeconds)
    || check.maxAgeSeconds < 1 || check.maxAgeSeconds > 86400) throw new Error('Invalid install check');
  return { kind: 'step-status', step: stepName(check.step), maxAgeSeconds: check.maxAgeSeconds };
}

function validateTailnetActor(step) {
  if (step.check?.kind === 'owner-tailnet-ssh' && (step.who !== 'owner' || !step.fix?.href)) {
    throw new Error('Tailnet checks require an owner page fix');
  }
}

/** @returns {InstallStep} */
function stepDefinition(value) {
  const step = object(value, ['name', 'label', 'check', 'fix', 'who']);
  const result = { name: stepName(step.name) };
  if (Object.hasOwn(step, 'label')) result.label = text(step.label, 160);
  if (Object.hasOwn(step, 'check')) result.check = stepCheck(step.check);
  if (Object.hasOwn(step, 'who')) {
    if (!['owner', 'Jin', 'kernel'].includes(step.who)
      && !(typeof step.who === 'string' && /^did:[a-z0-9]+:[A-Za-z0-9._:%-]{1,200}$/.test(step.who))) {
      throw new Error('Invalid install actor');
    }
    result.who = step.who;
  }
  if (Object.hasOwn(step, 'fix')) {
    if (!result.who) throw new Error('Install fix requires an actor');
    result.fix = stepFix(step.fix);
    if (result.who === 'owner' && !result.fix.href) throw new Error('Owner fixes require a page link');
  }
  validateTailnetActor(result);
  return result;
}

/**
 * Shared box/kernel validator. Returns a detached, deterministic declaration, never code.
 * @returns {InstallStep[]}
 */
export function validateSteps(value) {
  const manifest = object(value, ['version', 'steps']);
  if (manifest.version !== 1 || !Array.isArray(manifest.steps)
    || manifest.steps.length < 1 || manifest.steps.length > 32) throw new Error('Invalid install manifest');
  const steps = manifest.steps.map(stepDefinition);
  const names = new Set(steps.map(step => step.name));
  if (names.size !== steps.length) throw new Error('Duplicate install step');
  if (steps.some(step => step.check?.kind === 'step-status' && !names.has(step.check.step))) throw new Error('Unknown install check step');
  return steps;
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
