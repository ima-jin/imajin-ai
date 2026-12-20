import { NextRequest, NextResponse } from "next/server";
import { corsHeaders, corsOptions, getService, SERVICES } from "@imajin/config";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { readApiSpec } from "@/src/lib/kernel/api-specs";

/** Kernel services serve specs from local YAML files */
const KERNEL_SERVICES = new Set(
  SERVICES.filter((s) => s.category === "kernel").map((s) => s.name)
);


export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

export async function GET(request: NextRequest, props: { params: Promise<{ service: string }> }) {
  const params = await props.params;
  const cors = corsHeaders(request);
  const { service } = params;
  if (service === "cloudflare" || service === "warp") {
    const spec = readApiSpec(service);
    if (!spec) return NextResponse.json({ error: "Spec unavailable" }, { status: 404, headers: cors });
    return NextResponse.json(parseYaml(spec.content), {
      headers: { ...cors, "Cache-Control": "public, max-age=60" },
    });
  }

  if (!getService(service)) {
    return NextResponse.json({ error: "Unknown service" }, { status: 404, headers: cors });
  }

  // Kernel services: read spec directly from file (same process)
  if (KERNEL_SERVICES.has(service)) {
    const specPath = join(process.cwd(), "api-spec", `${service}.yaml`);
    if (!existsSync(specPath)) {
      return NextResponse.json(
        { error: `No spec for ${service}` },
        { status: 404, headers: cors }
      );
    }
    const text = readFileSync(specPath, "utf-8");
    const json = JSON.stringify(parseYaml(text));
    return new NextResponse(json, {
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
    });
  }

  // Userspace services: fetch from their own process (must include basePath)
  const svcDef = getService(service);
  let port: number;
  if (svcDef) {
    port = process.env.NODE_ENV === "production" ? svcDef.prodPort : svcDef.devPort;
  } else {
    port = 3000;
  }
  const internalUrl = `http://localhost:${port}`;

  try {
    const specPath = service === "corpus" ? "/spec" : `/${service}/api/spec`;
    const res = await fetch(`${internalUrl}${specPath}`, {
      next: { revalidate: 60 },
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: `Service ${service} returned ${res.status}` },
        { status: 502, headers: cors }
      );
    }

    const text = await res.text();
    const contentType = res.headers.get("content-type") || "";

    // Convert YAML responses to JSON for the client
    if (contentType.includes("yaml") || text.trimStart().startsWith("openapi:")) {
      const json = JSON.stringify(parseYaml(text));
      return new NextResponse(json, {
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
      });
    }

    return new NextResponse(text, {
      headers: { ...cors, "Content-Type": contentType || "text/plain", "Cache-Control": "public, max-age=60" },
    });
  } catch (err) {
    console.error(`Could not reach ${service} service`, err);
    return NextResponse.json(
      { error: `Could not reach ${service} service` },
      { status: 502, headers: cors }
    );
  }
}
