#!/usr/bin/env tsx
/**
 * Bootstrap from the provisioned node signing identity, including DFOS genesis.
 * Build as ESM via build:node-identity; run with the explicit kernel env-file path
 * documented in docs/ops/dfos-relay-recovery.md. No implicit env-file loading.
 */
import { runNodeGenesisCommand } from './lib/node-genesis-command';

void runNodeGenesisCommand('bootstrap');
