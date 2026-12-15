import { API_ORIGIN } from "../../../lib/server";
import { oidcMetadata, sessionSecret } from "@nodera/core/dist/oidc.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    sessionSecret();
    const [api] = await Promise.all([
      fetch(`${API_ORIGIN}/health/ready`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }),
      oidcMetadata(),
    ]);
    if (api.ok && (await api.json()).status === "ready")
      return Response.json({ status: "ready", service: "nodera-web" });
  } catch {
    // Never expose provider or database errors to a health probe.
  }
  return Response.json({ status: "not_ready" }, { status: 503 });
}
