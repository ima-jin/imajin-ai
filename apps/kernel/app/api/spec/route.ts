import { NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { cardRegistry } from "@/src/lib/cards";
export const dynamic = "force-dynamic";

const spec = `openapi: "3.1.0"
info:
  title: imajin www
  version: "1.0.0"
  description: Imajin home — articles, health dashboard, app launcher.
servers:
  - url: https://imajin.ai
    description: production
  - url: https://dev-www.imajin.ai
    description: dev
paths:
  /api/alpha:
    post:
      summary: Request alpha access or a demo (no account created)
      description: >-
        Public intake. Signed scoped render token, two-second minimum submit time,
        empty website honeypot and durable global/domain burst limits.
        Body limited to 16384 bytes. Suspected spam is stored privately and
        returns the identical success response without notifying anyone.
        Also accepts application/x-www-form-urlencoded native POST before
        hydration, redirecting on success with 303 to /alpha?received=1 without
        personal data in the URL.
        No submission content is logged. The configured operator receives a
        generic notification via the existing notify send path, without contact
        details, free text or a new email template.
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              additionalProperties: false
              required: [name, email, company, intent, purpose]
              properties:
                name: { type: string, minLength: 1, maxLength: 120 }
                email: { type: string, format: email, maxLength: 254 }
                company: { type: string, minLength: 1, maxLength: 200 }
                intent: { type: string, enum: [tester, integrator, partner, demo] }
                purpose: { type: string, minLength: 1, maxLength: 1000 }
                website: { type: string }
                formToken: { type: string, description: Signed render token from the form }
      responses:
        "200": { description: Request received (same envelope for suspected spam) }
        "303": { description: Native form stored; redirect to contact confirmation }
        "400": { description: Invalid fields or oversized body }
        "503": { description: Storage temporarily unavailable }
  /api/health:
    get:
      summary: System health check
      description: Returns status of all platform services
      responses:
        "200":
          description: Health status
  /api/subscribe:
    post:
      summary: Email subscription
      description: Guarded anonymous intake; identical success envelope for spam; no submitter email. Uses the shared formToken and website fields.
      responses:
        "200":
          description: Subscribed
`;

export function GET() {
  const root = parse(spec);
  const warp = parse(readFileSync(join(process.cwd(), "api-spec/warp.yaml"), "utf8"));
  const tailscale = parse(readFileSync(join(process.cwd(), "api-spec/tailscale.yaml"), "utf8"));
  return new NextResponse(stringify({
    ...root,
    paths: { ...root.paths, ...warp.paths, ...tailscale.paths },
    components: {
      ...warp.components,
      schemas: { ...warp.components?.schemas, ...tailscale.components?.schemas },
      securitySchemes: { ...warp.components?.securitySchemes, ...tailscale.components?.securitySchemes },
    },
    "x-imajin-cards": {
      version: 1,
      state: "Resolved live under the viewer session; never supplied by a placement or stored as step state.",
      actions: "Run under the human session, never the placing agent.",
      renderer: "React component kit; OpenUI adapter pending ima-jin/jin#4.",
      kinds: cardRegistry.describe(),
    },
  }), {
    headers: { "Content-Type": "text/yaml" },
  });
}
