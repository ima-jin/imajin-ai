'use client';

import { SummaryCard } from '@imajin/ui';
import './cloudflare.css';

import { approvalCardAnchorId } from './approval-anchor';
import { CloudflareField, JsonView, cfButton, cfInput } from './cloudflare-editors';
import { cloudflareFormText, validCloudflareZone, type CloudflareZone } from './cloudflare-client';
import { sections, useCloudflare, type Section } from './use-cloudflare';
import { CloudflareDnsTab, CloudflareCacheTab, CloudflareHostnamesTab, CloudflareHistoryTab } from './cloudflare-tabs';
import { CloudflareClassification } from './cloudflare-classification';

/** No token input: custody and grant issuance stay on the existing Import credential rail. */
export function CloudflarePanel({ initialZone, initialSection = 'DNS' }: Readonly<{ initialZone?: CloudflareZone; initialSection?: Section }> = {}) {
  const model = useCloudflare();
  const { zone, setZone, section, setSection, busy, notice, proposal, settings, setRecords, setRules, setHistory, setHostnames, setSettings, setPreview, setNotice, run, load } = model;
  return <SummaryCard title="Cloudflare operations" count={model.records.length} needsAction={!!notice} className="cloudflare-surface  min-w-0 space-y-3 border border-white/10 p-3" data-testid="cloudflare-panel">
    <p className="text-sm text-[var(--text-secondary)]">Use an exact verified zone domain and its Cloudflare zone ID.
      Import and seal credentials through Import credential above; this panel never receives keys.
      Actions use your authenticated DID, not an acting identity. Revoking the zone capability stops future operations.</p>
    <form className="grid min-w-0 gap-3 sm:grid-cols-2" onChange={() => { model.edge.invalidate(); setPreview(null); model.setCachePreview(null); }} onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const target = { domain: cloudflareFormText(data, 'domain').trim(), zoneId: cloudflareFormText(data, 'zoneId').trim() };
      const initial = cloudflareFormText(data, 'view') as Section;
      if (!validCloudflareZone(target)) { setNotice('Enter a canonical lowercase domain and a 32-character lowercase hexadecimal zone ID.'); return; }
      setZone(null); setRecords([]); setRules([]); setHistory([]); setHostnames([]); setSettings(null); setPreview(null);
      void run(async () => { await load(target, initial); setZone(target); setSection(initial); });
    }}>
      <CloudflareField label="Verified zone domain"><input name="domain" defaultValue={initialZone?.domain} placeholder="example.com" required autoCapitalize="none" spellCheck={false} disabled={busy} className={cfInput} /></CloudflareField>
      <CloudflareField label="Cloudflare zone ID"><input name="zoneId" defaultValue={initialZone?.zoneId} required pattern="[a-f0-9]{32}" autoCapitalize="none" spellCheck={false} disabled={busy} className={cfInput} /></CloudflareField>
      <CloudflareField label="Initial zone view"><select name="view" defaultValue={initialSection} className={cfInput} disabled={busy}>{sections.map((tab) => <option key={tab}>{tab}</option>)}</select></CloudflareField>
      <button type="submit" disabled={busy} className={cfButton}>Load zone</button>
    </form>
    {notice && <output aria-live="polite" className="block break-words text-sm text-[var(--sunset-purple)]">{notice}
      {proposal && <> <a className="underline" href={`#${approvalCardAnchorId(proposal)}`}>Review Cloudflare proposal</a></>}
    </output>}
    {zone && <>
      <p className="break-all font-mono text-xs">{zone.domain} · {zone.zoneId}</p>
      <nav aria-label="Cloudflare operations" className="flex flex-wrap gap-2">
        {sections.map((tab) => <button key={tab} type="button" disabled={busy} aria-pressed={section === tab} className={cfButton}
          onClick={() => void run(async () => { await load(zone, tab); setSection(tab); })}>{tab}</button>)}
        <button type="button" className={cfButton} disabled={busy} onClick={() => void run(() => load(zone, section))}>Refresh zone data</button>
      </nav>
      {section === 'DNS' && <CloudflareDnsTab model={model} />}
      {section === 'Edge classification' && <CloudflareClassification model={model} />}
      {(section === 'Settings / SSL' || section === 'SSL') && <div><h3 className="font-mono">Zone settings and SSL · read only</h3><JsonView value={settings} /></div>}
      {section === 'Cache rules' && <CloudflareCacheTab model={model} />}
      {section === 'Custom hostnames' && <CloudflareHostnamesTab model={model} />}
      {section === 'Signed history' && <CloudflareHistoryTab model={model} />}
    </>}
  </SummaryCard>;
}
