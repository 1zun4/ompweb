import { hostResources } from "@/lib/hosts/hub";

export function GET() {
  try {
    return Response.json({ hosts: hostResources() }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "The linked-hosts registry (omp-web/hosts.json) cannot be read" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
