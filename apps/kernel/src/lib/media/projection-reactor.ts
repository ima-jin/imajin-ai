// Relative imports for the media siblings (not "@/") so they resolve under the
// test runner, which loads these modules for real rather than mocking them.
import { readFile } from "node:fs/promises";
import { createLogger } from "@imajin/logger";
import {
  broker,
  publish,
  registerReactor,
  isBrokerRelease,
  type BusEvent,
  type BrokerRequest,
  type ReactorHandler,
} from "@imajin/bus";
import { db, assets } from "@/src/db";
import { eq } from "drizzle-orm";
import { parseReleasePolicy, type FieldReleasePolicy } from "./release-policy";
import { forEachSequential } from "../async/sequential";

/**
 * Release-gated projection reactor (#1207, EPIC #1204) — the heart of the
 * pattern.
 *
 * On `document.changed` (#1205) this reactor reads the authored document at
 * `payload.path`, parses its per-field release policy (#1206), and for each
 * declared field runs the EXISTING broker consent→scope→release→audit latch
 * (`broker()` in packages/bus) to decide whether that field materializes into
 * its DB projection. Released fields land in their EXISTING home; gated fields
 * are NEVER written — we gate at projection time, upstream of query, so a value
 * that was never materialized cannot leak (Q2: no generic release-gated
 * projection table). The broker's audit reactor writes the `broker_audit_log`
 * row for every consent-gated decision for free.
 *
 * ── Revoke-on-delete / reconcile (#1208) ────────────────────────────────────
 * The projection is RECONCILED to exactly match the current signed file on
 * every change: a declared field is either RELEASED (materialized via
 * {@link ProjectionSurface.apply}) or REMOVED (de-materialized via
 * {@link ProjectionSurface.remove}) because its data line was deleted or it is
 * now gated (`never` / consent withdrawn). Removal is detected by
 * reconcile-from-current — recomputing the released set from the CURRENT doc —
 * rather than a prevCid diff (the Lore blob store exposes no read-by-CID, so a
 * prior-content diff is not cheaply available, and reconcile-from-current is
 * sufficient: a removed field simply fails to re-materialize). `remove()` also
 * fires each surface's downstream revocation, reusing the existing revoke seam
 * (#1195/#1182) — delete = revoke, signed by the `.fair` re-sign already done
 * by `updateAssetContent()` (no second signing path).
 *
 * ── Import direction ────────────────────────────────────────────────────────
 * packages/bus MUST NOT import apps/kernel. This reactor lives on the KERNEL
 * side (it needs #1206's parseReleasePolicy and the kernel projection targets)
 * and registers itself with `registerReactor('project', ...)` from @imajin/bus
 * during the kernel media write path (see update-asset.ts), which is guaranteed
 * loaded before `document.changed` is published. DB writes use the kernel's
 * drizzle client; the broker call is the only bus surface consumed.
 */

const log = createLogger("kernel");

/**
 * Broker event type for the per-field projection decision. There is no
 * `bus_chain_configs` row for it, so `broker()` resolves the built-in default
 * chain (consent → scope → release → audit) — we reuse the latch unchanged.
 */
const PROJECTION_BROKER_TYPE = "document.project";

/** Declared purpose for the projection release decision (audited). */
const PROJECTION_PURPOSE = "document.projection";

/** Context handed to every projection surface for one `document.changed`. */
export interface ProjectionContext {
  /** The changed asset id (event.subject). */
  assetId: string;
  /** Owner DID (event.issuer). Owner-pinned by #1205 — the privileged actor. */
  ownerDid: string;
  /** Service scope (event.scope, e.g. "media"). */
  scope: string;
  /** Absolute path of the authored document on disk (payload.path). */
  path: string;
  /**
   * The ACTING delegate's app DID (`payload.appDid`, the token's `azp`) when
   * an app drove this edit for the owner (#2366). Undefined for a first-party
   * edit. Carried onto every {@link BrokerRequest} below purely so an alert
   * raised by the gate can name the delegate — it is NOT part of the consent
   * lookup, which stays keyed on `requester`/`subject` and fail-closed.
   */
  appDid?: string;
}

/**
 * A projection surface persists released field values into an EXISTING home
 * (Q2: `metadata.article`, `profile.profiles.field_visibility`, connector rows
 * — never a generic table). Gated fields are guaranteed ABSENT from `released`,
 * so a surface physically cannot leak them. Surfaces plug in via
 * {@link registerProjectionSurface} so #1209 (connector manifest → channel_links)
 * can add its own without touching the reactor core.
 */
export interface ProjectionSurface {
  readonly name: string;
  /**
   * GRANT / update. Materialize the currently-released field values into the
   * surface's home. `released` contains ONLY fields that passed the gate, so a
   * surface physically cannot leak a gated field.
   */
  apply(ctx: ProjectionContext, released: Record<string, unknown>): Promise<void>;
  /**
   * REVOKE / reconcile (#1208). De-materialize `removedFields` from the
   * surface's home AND fire this surface's downstream revocation for the ones
   * that were actually materialized. `removedFields` are the declared fields
   * the reactor reconciled as NO LONGER released this change (data line deleted
   * or newly gated). Implementations MUST be idempotent: a field that was never
   * materialized here is a no-op (no write, no spurious revoke). This is the
   * seam #1209's channel_links surface implements — it flips
   * `auth.channel_links.status='revoked'` for the removed scope rows and
   * publishes `channel.link.revoked` to kill the auth/refresh chain.
   */
  remove(ctx: ProjectionContext, removedFields: string[]): Promise<void>;
}

/**
 * Representative surface (#1207): project released fields into the asset's
 * existing `metadata.article` projection home (#1193). The standard article
 * block (slug/title/status/date) is still re-derived by
 * `deriveArticleProjection()`; this only MERGES the release-gated declared
 * fields on top. Gated fields are never merged, so they are absent from the
 * projection and cannot be queried/leaked.
 */
export const articleMetadataSurface: ProjectionSurface = {
  name: "article-metadata",
  async apply(ctx, released) {
    // Nothing released → nothing to materialize (also avoids a needless write).
    if (Object.keys(released).length === 0) return;

    const [row] = await db
      .select({ metadata: assets.metadata })
      .from(assets)
      .where(eq(assets.id, ctx.assetId))
      .limit(1);

    const existing =
      row?.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
    const article =
      existing.article && typeof existing.article === "object"
        ? (existing.article as Record<string, unknown>)
        : {};

    const metadata = { ...existing, article: { ...article, ...released } };

    await db
      .update(assets)
      .set({ metadata, updatedAt: new Date() })
      .where(eq(assets.id, ctx.assetId));
  },

  async remove(ctx, removedFields) {
    if (removedFields.length === 0) return;

    const [row] = await db
      .select({ metadata: assets.metadata })
      .from(assets)
      .where(eq(assets.id, ctx.assetId))
      .limit(1);

    const existing =
      row?.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
    const article =
      existing.article && typeof existing.article === "object"
        ? { ...(existing.article as Record<string, unknown>) }
        : {};

    // Only fields THIS surface actually materialized are de-materialized/revoked.
    // A gated field that was never projected here is a no-op — no needless write,
    // no spurious revoke (this also keeps the standard #1193 article block, e.g.
    // slug/title, untouched since the reactor never manages those keys).
    const actuallyRemoved = removedFields.filter((field) => field in article);
    if (actuallyRemoved.length === 0) return;

    for (const field of actuallyRemoved) delete article[field];

    const metadata = { ...existing, article };
    await db
      .update(assets)
      .set({ metadata, updatedAt: new Date() })
      .where(eq(assets.id, ctx.assetId));

    // Surface-owned downstream revocation (#1208): the projection release for
    // these fields is withdrawn, so we fire the existing `broker.consent.revoked`
    // seam (#1195/#1182) per removed field. The article demo has no auth/refresh
    // chain to kill, so this just demonstrates the MECHANISM; #1209's connector
    // surface fires `channel.link.revoked` instead. Fire-and-forget/non-fatal —
    // the file (signed) is authoritative.
    for (const field of actuallyRemoved) {
      publish("broker.consent.revoked", {
        issuer: ctx.ownerDid,
        subject: ctx.ownerDid,
        scope: ctx.scope,
        payload: {
          consentId: `${ctx.assetId}:${field}`,
          subject: ctx.ownerDid,
          grantedTo: null,
          purpose: PROJECTION_PURPOSE,
          context_id: ctx.assetId,
          context_type: "consent",
        },
      }).catch((err: unknown) =>
        log.error(
          { err: String(err), field, assetId: ctx.assetId },
          "projection revoke publish failed (non-fatal)",
        ),
      );
    }
  },
};

/** Registered projection surfaces, in apply order. */
const surfaces: ProjectionSurface[] = [articleMetadataSurface];

/** Plug in an additional projection surface (e.g. #1209 connector rows). */
export function registerProjectionSurface(surface: ProjectionSurface): void {
  surfaces.push(surface);
}

/** A single field's release decision. */
type FieldDecision = { release: true; value: unknown } | { release: false };

/**
 * Decide whether a single field materializes, mapping the #1206 release tier to
 * the broker latch:
 *
 *   never       → structural drop. The policy seals it; we never even ask the
 *                 broker and never materialize (strongest gate, rule 2).
 *   silent      → freely projectable (self & not sensitive). Public — no consent
 *                 required (mirrors #1003 "no rule = public pass-through").
 *   on-consent  → run broker() for the declared `viewer` scope; materialize iff
 *                 released.
 *   owner-only  → run broker() with the owner as the only permitted viewer; in a
 *                 shared projection home this releases only to the owner, so it is
 *                 gated out of any non-owner projection.
 *
 * All consent-gated tiers reuse `broker()` unchanged; its audit reactor records
 * the decision. Fail-closed: a rejection (or a value the broker filtered out)
 * yields `{ release: false }`.
 */
async function decideFieldRelease(
  ctx: ProjectionContext,
  field: string,
  value: unknown,
  policy: FieldReleasePolicy,
): Promise<FieldDecision> {
  switch (policy.release) {
    case "never":
      return { release: false };
    case "silent":
      return { release: true, value };
    case "on-consent":
    case "owner-only": {
      const requester =
        policy.release === "owner-only" ? ctx.ownerDid : policy.viewer ?? ctx.ownerDid;
      const request: BrokerRequest = {
        type: PROJECTION_BROKER_TYPE,
        requester,
        subject: ctx.ownerDid,
        ...(ctx.appDid ? { appDid: ctx.appDid } : {}),
        fields: [field],
        purpose: PROJECTION_PURPOSE,
        scope: ctx.scope,
        data: { [field]: value },
      };
      const result = await broker(PROJECTION_BROKER_TYPE, request);
      // The broker is used here as a GATE ("may this field materialize?"), not
      // as the disclosure channel. Per-field attestation mode (#1511/#1516)
      // redacts `result.data[field]` down to a signed predicate claim or the
      // `{ attested: true }` sentinel, which is the correct shape to hand a
      // third-party requester but NOT something to persist into the owner's own
      // projection home. So we materialize the authored value from the signed
      // document and use the broker purely for the allow/deny decision (which
      // its audit reactor still records).
      if (isBrokerRelease(result) && field in result.data) {
        return { release: true, value };
      }
      return { release: false };
    }
  }
}

/** Result of reconciling declared fields against the current signed doc. */
interface Reconciled {
  released: Record<string, unknown>;
  removed: string[];
}

/**
 * Reconcile-from-current (#1208): every declared field is either RELEASED
 * (materialized) or REMOVED (de-materialized + revoked) this change. A field is
 * removed when its data line was deleted (value absent) or it is now gated
 * (never / consent withdrawn / owner-filtered). The projection is thereby made
 * to exactly match the current signed file: delete = revoke.
 */
async function reconcileFields(
  ctx: ProjectionContext,
  fields: string[],
  data: Record<string, unknown>,
  releasePolicy: Record<string, FieldReleasePolicy>,
): Promise<Reconciled> {
  const released: Record<string, unknown> = {};
  const removed: string[] = [];
  // Sequential on purpose: each broker decision is audited, so fields are decided one at a time in declaration order.
  await forEachSequential(fields, async (field) => {
    const value = data[field];
    if (value === undefined) {
      // Declared but absent in truth-data → its data line was deleted. Reconcile
      // it OUT of the projection (and revoke it) rather than leaving it stale.
      removed.push(field);
      return;
    }
    const decision = await decideFieldRelease(ctx, field, value, releasePolicy[field]);
    if (decision.release) {
      released[field] = decision.value;
    } else {
      // Gated (never / unconsented / owner-filtered) → ABSENT from the
      // projection; de-materialize any prior materialization and revoke.
      removed.push(field);
    }
  });
  return { released, removed };
}

/** Fan the reconciled result out to every registered surface (non-fatal each). */
async function applyToSurfaces(ctx: ProjectionContext, { released, removed }: Reconciled): Promise<void> {
  // Sequential on purpose: surfaces are applied in registration order, apply before remove for each.
  await forEachSequential(surfaces, async (surface) => {
    try {
      await surface.apply(ctx, released);
    } catch (err) {
      log.error(
        { err: String(err), surface: surface.name, assetId: ctx.assetId },
        "projection surface apply failed (non-fatal)",
      );
    }
    if (removed.length === 0) return;
    try {
      await surface.remove(ctx, removed);
    } catch (err) {
      log.error(
        { err: String(err), surface: surface.name, assetId: ctx.assetId },
        "projection surface remove failed (non-fatal)",
      );
    }
  });
}

/**
 * The `project` reactor handler. Best-effort/non-fatal: the file is the signed
 * source of truth, so any failure self-heals on the next edit rather than
 * corrupting the projection.
 */
export const projectReactor: ReactorHandler = async (event: BusEvent) => {
  const payload = event.payload as { path?: string; appDid?: string } | undefined;
  const path = payload?.path;
  if (!path) {
    log.warn({ event: event.type, subject: event.subject }, "project reactor: missing payload.path");
    return;
  }

  let content: string;
  try {
    content = await readFile(path, "utf-8");
  } catch (err) {
    log.error({ err: String(err), path }, "project reactor: could not read document");
    return;
  }

  const parsed = parseReleasePolicy(content);
  if ("error" in parsed) {
    // Fail-closed (rule 2): a malformed/over-broad release header projects
    // NOTHING rather than materializing an unvalidated claim.
    log.warn(
      { err: parsed.error, subject: event.subject },
      "project reactor: invalid release policy; projecting nothing",
    );
    return;
  }

  const { releasePolicy, data } = parsed;
  // #3071 ruling: read the signed source at disclosure time. No surface may
  // copy even public legal fields into article metadata or another projection.
  if (data.kind === "legal-entity") return;
  const fields = Object.keys(releasePolicy);
  // An empty scope manifest withdraws its previous footprint, including the
  // registry snapshot. Other document kinds retain their no-op semantics.
  if (fields.length === 0 && data.kind !== "scope-manifest") return;

  const ctx: ProjectionContext = {
    assetId: event.subject,
    ownerDid: event.issuer,
    scope: event.scope,
    path,
    ...(payload?.appDid ? { appDid: payload.appDid } : {}),
  };

  const reconciled = await reconcileFields(ctx, fields, data, releasePolicy);
  await applyToSurfaces(ctx, reconciled);
};

let registered = false;

/**
 * Register the `project` reactor with the bus registry. Idempotent, mirroring
 * `ensureVaultHotReloadReactorRegistered()` — called from the media write path
 * (update-asset.ts) so it is guaranteed registered before `document.changed`
 * is published in the same process.
 */
export function ensureProjectReactorRegistered(): void {
  if (registered) return;
  registerReactor("project", projectReactor);
  registered = true;
  log.info({ reactor: "project" }, "Release-gated projection reactor registered");
}
