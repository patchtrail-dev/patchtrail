export interface Env {
  CREEM_API_KEY: string;
  CREEM_API_BASE?: string;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "patchtrail-license-proxy" });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const routeMap: Record<string, string> = {
      "/activate": "/licenses/activate",
      "/validate": "/licenses/validate",
      "/deactivate": "/licenses/deactivate",
    };
    const upstreamPath = routeMap[url.pathname];
    if (!upstreamPath) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    if (!env.CREEM_API_KEY) {
      return jsonResponse({ error: "Server secret not configured" }, 500);
    }

    let payload: Record<string, unknown>;
    try {
      payload = (await request.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const key = typeof payload.key === "string" ? payload.key.trim() : "";
    if (!key) {
      return jsonResponse({ error: "Missing license key" }, 400);
    }

    const upstreamBody: Record<string, string> = { key };
    if (url.pathname === "/activate") {
      upstreamBody.instance_name =
        typeof payload.instance_name === "string" && payload.instance_name.trim()
          ? payload.instance_name.trim().slice(0, 64)
          : "desktop-device";
    } else {
      const instanceId =
        typeof payload.instance_id === "string" ? payload.instance_id.trim() : "";
      if (!instanceId) {
        return jsonResponse({ error: "Missing instance_id" }, 400);
      }
      upstreamBody.instance_id = instanceId;
    }

    const base = (env.CREEM_API_BASE || "https://api.creem.io/v1").replace(/\/+$/, "");
    let upstreamResp: Response;
    try {
      upstreamResp = await fetch(`${base}${upstreamPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": env.CREEM_API_KEY,
        },
        body: JSON.stringify(upstreamBody),
      });
    } catch {
      return jsonResponse({ error: "Upstream licensing service unreachable" }, 502);
    }

    const raw = (await upstreamResp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstreamResp.ok) {
      const safeMessage =
        upstreamResp.status === 404
          ? "License key not found"
          : upstreamResp.status === 410
            ? "License key expired"
            : upstreamResp.status === 403
              ? "Activation limit reached or key disabled"
              : "License request rejected";
      return jsonResponse({ error: safeMessage }, upstreamResp.status);
    }

    const instanceObj =
      raw.instance && typeof raw.instance === "object"
        ? (raw.instance as Record<string, unknown>)
        : undefined;

    return jsonResponse(
      {
        status: raw.status || "active",
        instance_id: raw.instance_id || instanceObj?.id || "",
        expires_at: raw.expires_at || undefined,
      },
      200
    );
  },
};
