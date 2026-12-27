#!/usr/bin/env tsx
/**
 * Bootstrap from the provisioned node signing identity, including DFOS genesis.
 * Run from the repository root with the explicit kernel tsconfig/env-file path
 * documented in docs/ops/dfos-relay-recovery.md. No implicit env-file loading.
 */
import { runNodeGenesisCommand } from './lib/node-genesis-command';

void runNodeGenesisCommand('bootstrap');
