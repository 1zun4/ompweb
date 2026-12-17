import { apiErrorResponse, opErrorResponse, requestJson, resolveWorkspaceHost } from "@/lib/api-utils";
import { isRecord } from "@/lib/type-guards";

const INVALID = { error: "Invalid branch request", code: "invalid_request" };

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const resolved = await resolveWorkspaceHost(params.get("hostId") ?? undefined, null);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.workspaceOps.gitBranches(params.get("cwd") ?? "", false);
    return result.ok ? Response.json(result.value) : opErrorResponse(result);
  } catch (error) { return apiErrorResponse(error); }
}

export async function POST(request: Request) {
  try {
    const parsed = await requestJson(request, 64 * 1024);
    if ("response" in parsed) return parsed.response;
    const { body } = parsed;
    if (!isRecord(body) || typeof body.cwd !== "string" || (body.hostId !== undefined && typeof body.hostId !== "string")) return Response.json(INVALID, { status: 400 });
    const resolved = await resolveWorkspaceHost(body.hostId, null);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.workspaceOps.gitBranches(body.cwd, true);
    return result.ok ? Response.json(result.value) : opErrorResponse(result);
  } catch (error) { return apiErrorResponse(error); }
}

export async function PATCH(request: Request) {
  try {
    const parsed = await requestJson(request, 64 * 1024);
    if ("response" in parsed) return parsed.response;
    const { body } = parsed;
    if (!isRecord(body) || typeof body.cwd !== "string" || typeof body.branch !== "string" || typeof body.autoUpdate !== "boolean"
      || (body.hostId !== undefined && typeof body.hostId !== "string")) return Response.json(INVALID, { status: 400 });
    const resolved = await resolveWorkspaceHost(body.hostId, null);
    if ("response" in resolved) return resolved.response;
    const result = await resolved.host.workspaceOps.setBranchAutoUpdate(body.cwd, body.branch, body.autoUpdate);
    return result.ok ? Response.json({ success: true }) : opErrorResponse(result);
  } catch (error) { return apiErrorResponse(error); }
}
