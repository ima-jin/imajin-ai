'use client';

import { UsageFeedPanel } from './usage-feed-panel';
import { DecisionsPanel } from './decisions-panel';
import { OperatorApprovalsPanel } from './operator-approvals-panel';
import { VaultKeysPanel } from './vault-keys-panel';
import { VaultImportPanel } from './vault-import-panel';
import { CloudflarePanel } from './cloudflare-panel';
import { AccessBearersPanel } from './access-bearers-panel';
import { ProvisionAppPanel } from './provision-app-panel';
import { AppSecretsPanel } from './app-secrets-panel';
import { RegisteredAppsPanel } from './registered-apps-panel';
import { RegisteredAppScopesPanel } from './registered-app-scopes-panel';
import { GrantsPanel } from './grants-panel';
import { SpendPanel } from './spend-panel';
import { RunsPanel } from './runs-panel';
import { FrontDoorPanel } from './front-door-panel';
import { PushSubscribeButton } from './push-subscribe-button';
import { RecordPanel } from './record-panel';
import { AgentIdentityPanel } from './agent-identity-panel';
import { BoxProvisioningPanel } from './box-provisioning-panel';
import { AlphaSubmissionsPanel } from './alpha-submissions-panel';
import { MyAgentsPanel } from './my-agents-panel';
import { PersonalJinScope } from './personal-jin-scope';

// ─── Main page ────────────────────────────────────────────────────────────────
//
// #2293: the pre-#2059 legacy GitHub confirm rail (an inline proposal table
// backed by `GET /github/api/proposals` + `POST/DELETE /github/api/confirm/
// [proposalId]`) that used to render here has been folded into
// OperatorApprovalsPanel below — GitHub write proposals now appear as
// `source: 'github'` cards on the single typed operator-approvals queue,
// same decide route, same operator countersign, same fan-out as every other
// kind. See `operator-approvals-panel.tsx`'s `github` renderer and
// `src/lib/github/approvals-execution.ts`.

export default function JinPage() {
  return (
    <div className="min-h-screen bg-[#0a0a0a] text-gray-100">
      {/* Header */}
      <header className="border-b border-gray-800 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-2xl font-bold text-amber-500">人</span>
          <div>
            <h1 className="text-base font-semibold leading-tight">/jin</h1>
            <p className="text-xs text-gray-500">Agent identities and pending proposals — human approval surface</p>
          </div>
        </div>
        {/* #2291 — phone push path: install-to-home-screen PWA + web-push
            opt-in. Renders nothing for a non-operator or unsupported browser. */}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <a href="/jin/org-settings" className="text-sm text-amber-400 underline">Organization settings</a>
          <PushSubscribeButton />
        </div>
      </header>

      <main className="flex flex-col gap-3 px-6 py-4 [&>section]:order-2 [&>section[data-needs-action=true]]:order-1">
        <OperatorApprovalsPanel />
        <RunsPanel />
        <PersonalJinScope notice><AgentIdentityPanel /></PersonalJinScope>
        <MyAgentsPanel />
        <PersonalJinScope><BoxProvisioningPanel /></PersonalJinScope>
        <AlphaSubmissionsPanel />
        <DecisionsPanel />
        <PersonalJinScope allowNode><VaultKeysPanel /></PersonalJinScope>
        <VaultImportPanel />
        <CloudflarePanel />
        <AccessBearersPanel />
        <ProvisionAppPanel />
        <AppSecretsPanel />
        <RegisteredAppsPanel />
        <RegisteredAppScopesPanel />
        <FrontDoorPanel />
        <GrantsPanel />
        <RecordPanel />
        <SpendPanel />
        <UsageFeedPanel />
      </main>
    </div>
  );
}
