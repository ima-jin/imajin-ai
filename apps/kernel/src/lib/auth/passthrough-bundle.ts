import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { RenderedTree } from '@imajin/claw-envelope';
import { approvedPassthroughRelease } from './passthrough-release';

export async function addPassthroughBundle(rendered: RenderedTree): Promise<RenderedTree> {
  const { release } = await approvedPassthroughRelease();
  const assetRoot = resolve(process.cwd(), '../../deploy/agent-passthrough');
  const assets = await Promise.all(['install.mjs', 'update.mjs'].map(async name => ({
    relativePath: `passthrough/${name}`, content: await readFile(resolve(assetRoot, name), 'utf8'),
  })));
  return {
    ...rendered,
    files: [
      ...rendered.files.map(file => file.relativePath === 'openclaw/SETUP.md' ? {
        ...file, content: `${file.content}
## Agent-mode kernel passthrough
The bundle pins production-approved SHA ${release.sha} (SHA-256 ${release.sha256}).
The bundle's passthrough/ directory must be root-owned and not writable by non-root users before running the installer.
Its install.mjs, update.mjs and release.json files and all parent directories must
also be root-owned, not writable by non-root users, and not symlinks.
Have an operator verify and stage the bundle in a trusted root-owned location
(not an agent-writable home or temporary directory); do not bypass the check.
After filling keypairPath in your actual openclaw.json, run:

    node passthrough/install.mjs --dry-run /absolute/path/to/openclaw.json
    sudo node passthrough/install.mjs /absolute/path/to/openclaw.json

The installer uses the agent's own existing keypair in place; it never copies it
or /etc/imajin/infer-passthrough.env. It installs a prebuilt artifact, not pnpm,
git, a GitHub runner/token, or kernel environment credentials.
The initial pull must still match this pin; download a new bundle if production changed.
Verify curl --fail http://127.0.0.1:8787/healthz and /health (authMode=agent),
then restart the gateway and check imajin model discovery returns models.
The rendered mcp.servers.imajin declaration is disabled deliberately.
Plugin status probes are not the host's MCP tool transport; caller-bound
host authentication remains tracked in ima-jin/openclaw-imajin-plugin#221.
An inference-only self-app grant cannot authenticate MCP, and x-acting-as
cannot replace Imajin's consent-bound agent assignment. See the MCP section
above and docs/ops/openclaw-mcp.md before enabling an isolated agent profile.
Do not configure static MCP headers or host-static mode as a workaround.
`,
      } : file),
      ...assets,
      { relativePath: 'passthrough/release.json', content: JSON.stringify(release, null, 2) + '\n' },
    ],
    manualSteps: [...rendered.manualSteps,
      'Install the agent-mode passthrough and kernel-attested updater from passthrough/install.mjs (see SETUP.md).',
      'Keep the rendered MCP server disabled until caller-bound authentication and Imajin agent consent are verified; see ima-jin/openclaw-imajin-plugin#221.'],
  };
}
