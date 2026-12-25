export type { PaymentRequestKind, PaymentRequestStatus } from '@/src/db';
import type { ReleasedLegalEntity } from '@/src/lib/profile/legal-entity-release';

/** Public legal fields plus the display-name fallback, frozen at issue time. */
export type PaymentRequestIssuerSnapshot = ReleasedLegalEntity & { displayName: string };

/** A single line item on a payment_request. Mirrors `CheckoutItem`'s shape (`apps/kernel/src/lib/pay/checkout.ts`) for consistency across pay surfaces. */
export interface PaymentRequestLineItem {
  name: string;
  description?: string;
  /** Unit price in minor units (e.g. cents), per `packages/money`. */
  amount: number;
  quantity: number;
}

/** A `.fair` fee manifest (the shape `buildFairManifest` returns) plus the `total` it was built against — see `manifest.ts` for why `total` rides alongside the fee chain. */
export interface PaymentRequestFairManifest {
  version: string;
  /** Server-owned issue-time snapshot (#3072). Absent on legacy requests. */
  issuer?: PaymentRequestIssuerSnapshot;
  /** #2421 — `'1.2'` exactly when `taxes[]` is present (#2419's `.fair` version for trust-liability tax); omitted otherwise. */
  fair?: string;
  fees: unknown[];
  chain: unknown[];
  distributions: unknown[];
  attribution: unknown[];
  total: { amount: number; currency: string };
  /**
   * #2419/#2421 — present when the request charges trust-liability tax.
   * `total` above stays the PRE-TAX subtotal (the same `Money` the line
   * items sum to — see `service.ts`'s `validateLineItems`/
   * `validateCustomPaymentRequestManifest`) and equals the row's
   * `subtotal_amount`, NOT its `total_amount` (which is subtotal + tax);
   * tax is added on top as separate Stripe line items. Every
   * `taxes[].basisAmount` must equal `total.amount`.
   */
  taxes?: Array<{
    jurisdiction: string;
    kind: string;
    rateBps: number;
    basisAmount: number;
    amount: number;
    collectorDid: string;
    remitTo: string;
    registrationNumber: string;
  }>;
}

/** One tax line as shown on the pay page and carried by receipt attestations (#2421). `registrationNumber` prints next to the tax line — it is public by design (#2420). */
export interface PaymentRequestTaxLine {
  jurisdiction: string;
  kind: string;
  rateBps: number;
  /** Minor units. */
  amount: number;
  registrationNumber: string;
}

/** Subtotal → tax → total breakdown of a payment_request that charges tax (#2421); `total = subtotalAmount + taxTotalAmount`. */
export interface PaymentRequestTaxBreakdown {
  subtotalAmount: number;
  taxTotalAmount: number;
  taxes: PaymentRequestTaxLine[];
}

export type PaymentRequestSettlementMethod = 'manual' | 'stripe' | 'mjnx' | 'emt';

export interface PaymentRequestSettlementRef {
  method: PaymentRequestSettlementMethod;
  note?: string;
  /** Who asserted the settlement — the caller DID for `manual` and `emt` (#2665: the issuer, or whoever acts for the issuer business, confirms the deposit arrived). Omitted for `stripe` (#2209): that path is kernel-signed, not a human assertion. */
  asserted_by?: string;
  /** `method: 'emt'` only (#2665) — the transfer memo the payer was told to quote (the document number), so the receipt and the issuer's bank record line up. */
  reference?: string;
  settled_at: string;
  /** `method: 'stripe'` only (#2209) — the Checkout session that paid this request. */
  checkout_session_id?: string;
  /** `method: 'stripe'` only (#2209) — the underlying PaymentIntent, when Stripe reports one. */
  payment_intent_id?: string | null;
  /**
   * `method: 'stripe'` only (#2754) — the charge ran on the ISSUER'S OWN Stripe account
   * (BYO connector), so no platform ledger settlement exists or may ever be run for it
   * (`retryPaymentRequestStripeSettlement` refuses).
   */
  byo?: true;
}
