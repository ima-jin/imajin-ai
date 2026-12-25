import { getLegalEntity } from '@/src/lib/profile/legal-entity';
import type { PaymentRequestFairManifest, PaymentRequestIssuerSnapshot } from './types';

/** Anonymous disclosure is deliberate: a public invoice must never freeze consent-only values. */
export async function snapshotIssuer(issuerDid: string, displayName: string): Promise<PaymentRequestIssuerSnapshot> {
  const released = await getLegalEntity(issuerDid, null);
  return { ...released, displayName };
}

/** Only stored request data, never the live legal-entity record or profile location. */
export function issuerSnapshotOf(fairManifest: unknown): PaymentRequestIssuerSnapshot | null {
  return (fairManifest as PaymentRequestFairManifest | null)?.issuer ?? null;
}

/** Both legal and trading names remain visible without changing the invoice layout. */
export function snapshotNameOf(issuer: PaymentRequestIssuerSnapshot): string {
  return [...new Set([issuer.legalName, issuer.operatingName || issuer.displayName].filter(Boolean))].join(' · ');
}

/** Partial addresses are intentional: every component has its own disclosure gate. */
export function snapshotAddressOf(issuer: PaymentRequestIssuerSnapshot | null): string | null {
  const address = issuer?.address;
  if (!address) return null;
  return [address.line1, address.line2, address.city, address.region, address.postalCode, address.country]
    .filter(Boolean).join('\n') || null;
}
