import { createHash } from "crypto";
import { ifNoneMatchSatisfied } from "@/lib/api-utils";
import { listSessionsAllHosts } from "@/lib/hosts/session-index";
import { getRunningRpcSessions } from "@/lib/rpc-manager";
import { loadSessionPins } from "@/lib/session-pin-registry";

// The session list mixes on-disk sessions with the live runningSessionIds set,
// which changes on every agent turn, so it must never be cached by proxies or
// the browser. An ETag is still computed so conditional GETs short-circuit to
// a 304 when nothing changed (cheap client-side polling, server-side response
// body skipped).
const SESSION_LIST_HEADERS = {
  "Cache-Control": "no-store",
  Vary: "Cookie",
} as const;

export async function GET(req: Request) {
  try {
    const filterId = new URL(req.url).searchParams.get("id");

    const sessions = await listSessionsAllHosts();
    const runningSessions = getRunningRpcSessions();
    const runningSessionIds = runningSessions.map((s) => s.id);

    if (filterId) {
      const matched = sessions.filter((s) => s.id === filterId);
      const body = { sessions: matched, runningSessionIds, runningSessions };
      const bodyJson = JSON.stringify(body);
      return new Response(bodyJson, {
        headers: { "Content-Type": "application/json", ...SESSION_LIST_HEADERS },
      });
    }

    // Pins are read fresh (a tiny file) so a pin made on another device shows on
    // the next poll. Pins whose session is gone (deleted or archived elsewhere)
    // are left out; live sessions not yet flushed to disk keep theirs.
    const listedIds = new Set([...sessions.map((s) => s.id), ...runningSessionIds]);
    const pinnedSessionIds = loadSessionPins().filter((id) => listedIds.has(id));
    const body = { sessions, runningSessionIds, runningSessions, pinnedSessionIds };
    const bodyJson = JSON.stringify(body);
    // Gzip and identity carry the same JSON but not the same bytes.
    const etag = `W/"${createHash("sha1").update(bodyJson).digest("hex").slice(0, 16)}"`;
    const headers = { ...SESSION_LIST_HEADERS, ETag: etag, Vary: "Cookie, Accept-Encoding" };
    if (ifNoneMatchSatisfied(req.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(bodyJson, { headers: { ...headers, "Content-Type": "application/json" } });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error), code: "internal_error" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
