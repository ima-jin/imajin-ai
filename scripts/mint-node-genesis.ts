#!/usr/bin/env tsx
/**
 * Mint the configured node's missing DFOS genesis from its EXISTING key.
 * No key/DID arguments, key generation, replacement, replay or env-file guessing.
 * See docs/ops/dfos-relay-recovery.md for the reviewed post-merge operator path.
 */
import { runNodeGenesisCommand } from './lib/node-genesis-command';

void runNodeGenesisCommand('repair');
