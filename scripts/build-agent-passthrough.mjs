#!/usr/bin/env node
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
// tsx already pins esbuild in the frozen lockfile; no build tool on agent VMs.
const { build } = createRequire(require.resolve('tsx/package.json'))('esbuild');
const git = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
const sha = execFileSync(git, ['-c', `safe.directory=${root}`, 'rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid build SHA');
const output = resolve(root, 'data/infer-passthrough');
await mkdir(output, { recursive: true });
// Auth is built by production's package prerequisite, before this step.
await readFile(resolve(root, 'packages/auth/dist/index.js'));
const result = await build({
  entryPoints: [resolve(root, 'packages/openclaw-infer-passthrough/src/server.ts')],
  bundle: true, packages: 'bundle', platform: 'node', target: 'node22', format: 'esm',
  write: false, metafile: true,
  // Some dependencies use createRequire even in ESM output.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __dirnameOf } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameOf(__filename);" },
});
if (Object.values(result.metafile.outputs).some(output => output.imports.some(item => !item.path.startsWith('node:') && !require('node:module').isBuiltin(item.path)))) {
  throw new Error('Artifact contains an unbundled dependency');
}
const artifact = gzipSync(result.outputFiles[0].contents, { level: 9 });
const metadata = { sha, sha256: createHash('sha256').update(artifact).digest('hex'), bytes: artifact.length, format: 'mjs.gz' };
await writeFile(resolve(output, `${sha}.mjs.gz.next`), artifact);
await writeFile(resolve(output, `${sha}.json.next`), JSON.stringify(metadata) + '\n');
await rename(resolve(output, `${sha}.mjs.gz.next`), resolve(output, `${sha}.mjs.gz`));
await rename(resolve(output, `${sha}.json.next`), resolve(output, `${sha}.json`));
console.log(`Prebuilt passthrough ${sha}: ${artifact.length} bytes, SHA-256 ${metadata.sha256}`);
