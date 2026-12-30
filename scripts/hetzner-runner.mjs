#!/usr/bin/env node
import process from 'node:process';
import console from 'node:console';
import { parseArgs, validateConfig, BLOCKED } from '../deploy/hetzner-runner/config.mjs';
import { readProtectedJson, runController } from '../deploy/hetzner-runner/runtime.mjs';

try {
  const args = parseArgs(process.argv.slice(2));
  // Even a missing config must not obscure this pre-spend safety interlock.
  if (args.action === 'up') throw new Error(BLOCKED);
  const config = validateConfig(await readProtectedJson('/etc/imajin/hetzner-runner.json'));
  console.log(JSON.stringify(await runController(config, args)));
} catch {
  // Never forward exception text from credential/filesystem/provider boundaries.
  console.error(process.argv[2] === 'up' ? BLOCKED : 'hetzner-runner unavailable; check protected configuration, vault grants and controller journal');
  process.exitCode = 1;
}
