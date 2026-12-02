import { NextRequest, NextResponse } from "next/server";
import { corsHeaders, corsOptions, SERVICES, buildPublicUrl } from "@imajin/config";
import type { ServiceVisibility, ServiceCategory } from "@imajin/config";

export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

export function GET(request: NextRequest) {
  const cors = corsHeaders(request);

  return NextResponse.json({
    services: [...SERVICES.map((s) => {
      const url = buildPublicUrl(s.name);
      const isExternal = !!(s.externalUrl || s.wwwPath);
      return {
        name: s.name,
        description: s.description,
        icon: s.icon,
        label: s.label,
        visibility: s.visibility as ServiceVisibility,
        category: s.category as ServiceCategory,
        url,
        ...(isExternal && { externalUrl: url }),
        ...(!isExternal && s.name !== "kernel" && { spec: `${url}/api/spec` }),
      };
    }), {
      name: "cloudflare", label: "Cloudflare", description: "Verified-zone operations through kernel-held credentials",
      icon: "cloud", visibility: "public", category: "kernel",
      url: "/cloudflare", spec: "/cloudflare/api/spec",
    }, {
      name: "warp", label: "Warp", description: "Read-only environment discovery through the principal's sealed Warp key",
      icon: "cloud", visibility: "public", category: "kernel",
      url: "/warp", spec: "/warp/api/spec",
    }],
  }, { headers: cors });
}
