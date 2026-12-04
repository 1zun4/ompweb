import { apiErrorResponse, opErrorResponse, resolveWorkspaceHost } from "@/lib/api-utils";
import { invalidateHostSessionList } from "@/lib/hosts/session-index";
import { parseJsonWithinLimit } from "@/lib/bounded-form-data";
import { isRecord } from "@/lib/type-guards";

export async function POST(request: Request) {
  try {
    const body: unknown = await parseJsonWithinLimit(request, 64 * 1024);
    if (!isRecord(body) || typeof body.cwd !== "string" || typeof body.dryRun !== "boolean"
      || !Array.isArray(body.keep) || !body.keep.every((entry): entry is string => typeof entry === "string")
      || (body.hostId !== undefined && typeof body.hostId !== "string")) return Response.json({ error: "Invalid worktree request", code: "invalid_request" }, { status: 400 });
    const resolved = await resolveWorkspaceHost(body.hostId, null);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.workspaceOps.cleanWorktrees(body.cwd, body.keep, body.dryRun);
    if (!result.ok) return opErrorResponse(result);
    if (!body.dryRun && result.value.removed.length) invalidateHostSessionList(resolved.host.id);
    return Response.json(result.value);
  } catch (error) { return apiErrorResponse(error); }
}
