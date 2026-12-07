"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentPropsWithoutRef } from "react";
import { Popover } from "@base-ui/react/popover";
import { ArrowDown, ArrowUp, BrushCleaning, Check, GitFork, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { comparableProjectPath } from "@/lib/comparable-path";
import type { GitBranch, GitBranches } from "@/lib/git-types";
import type { WorktreeCleanup } from "@/lib/workspace-types";
import { displayCwd, projectLabel, type WorktreeContext } from "./SessionSidebar-helpers";
import { PathLabel, SidebarIconButton } from "./SessionSidebar-chrome";
import { ConfirmDialog } from "./ui/field";
import { toast } from "./ui/toast";

const MAX_BRANCH_ROWS = 200;
const MONO = { flex: 1, fontFamily: "var(--font-mono)" } as const;
const COUNT = { display: "inline-flex", alignItems: "center", flexShrink: 0, color: "var(--text-dim)", fontSize: 11, fontVariantNumeric: "tabular-nums" } as const;

function BranchStatus({ branch, lead }: { branch?: GitBranch; lead?: string | null }) {
  const { t } = useI18n();
  const meta = [lead, branch?.upstream].filter(Boolean).join(" · ");
  return (
    <>
      {meta && <span className="picker-row-meta" title={meta}>{meta}</span>}
      {branch?.gone && <span style={{ flexShrink: 0, color: "var(--status-error)", fontSize: 10 }}>{t("sessionSidebar.upstreamGone")}</span>}
      {!!branch?.ahead && (
        <span role="img" aria-label={t("sessionSidebar.ahead", { count: branch.ahead })} title={t("sessionSidebar.ahead", { count: branch.ahead })} style={COUNT}>
          <ArrowUp size={10} strokeWidth={2} aria-hidden="true" />{branch.ahead}
        </span>
      )}
      {!!branch?.behind && (
        <span role="img" aria-label={t("sessionSidebar.behind", { count: branch.behind })} title={t("sessionSidebar.behind", { count: branch.behind })} style={COUNT}>
          <ArrowDown size={10} strokeWidth={2} aria-hidden="true" />{branch.behind}
        </span>
      )}
      {branch?.dirty && (
        <span role="img" aria-label={t("sessionSidebar.dirty")} title={t("sessionSidebar.dirty")}
          style={{ width: 6, height: 6, flexShrink: 0, borderRadius: "50%", background: "var(--status-modified)" }} />
      )}
    </>
  );
}

/** File-panel Worktrees tab: the active Git workspace's worktrees — the only
 *  place to switch, create, and remove them. Switching moves the sidebar's
 *  effective cwd (where a new session starts); the open session is unchanged. */
export function WorktreesPanel({ ctx, onSelected }: { ctx: WorktreeContext | null; onSelected?: () => void }) {
  const { t } = useI18n();
  const [homeDir, setHomeDir] = useState("");
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<GitBranches | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [leftover, setLeftover] = useState<WorktreeCleanup | null>(null);
  const newInputRef = useRef<HTMLInputElement>(null);
  const latestLoad = useRef(0);
  const hostId = ctx?.error ? undefined : ctx?.hostId;
  const projectRoot = ctx?.error ? undefined : ctx?.projectRoot;
  const worktreesKey = ctx?.worktrees.map((wt) => `${wt.path}\n${wt.branch ?? ""}`).join("\n");

  useEffect(() => {
    const controller = new AbortController();
    setHomeDir("");
    if (hostId) fetch(`/api/home?${new URLSearchParams({ hostId })}`, { signal: controller.signal })
      .then((r) => r.json()).then((d: { home?: string }) => { if (!controller.signal.aborted && d.home) setHomeDir(d.home); }).catch(() => {});
    return () => controller.abort();
  }, [hostId]);

  const loadBranches = useCallback(async (fetchOrigin: boolean, signal?: AbortSignal) => {
    if (!hostId || !projectRoot) return;
    const load = ++latestLoad.current;
    try {
      const list = () => fetch(`/api/git/branches?${new URLSearchParams({ cwd: projectRoot, hostId })}`, { signal });
      let res = fetchOrigin
        ? await fetch("/api/git/branches", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: projectRoot, hostId }), signal })
        : await list();
      if (res.status === 501 && fetchOrigin) res = await list();
      const data = await res.json().catch(() => ({})) as Partial<GitBranches> & { error?: string; code?: string };
      if (load !== latestLoad.current || res.status === 501) return;
      if (!res.ok || !data.branches) throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
      setListing({ branches: data.branches, fetchError: data.fetchError ?? null });
      if (fetchOrigin || data.fetchError) setError(data.fetchError ?? null);
    } catch (e) {
      if (load === latestLoad.current && !signal?.aborted) throw e;
    }
  }, [hostId, projectRoot]);

  useEffect(() => {
    const controller = new AbortController();
    loadBranches(false, controller.signal).catch((e) => setError(e instanceof Error ? e.message : String(e)));
    return () => controller.abort();
  }, [loadBranches, worktreesKey]);

  const branches = useMemo(() => new Map(listing?.branches.map((branch) => [branch.name, branch])), [listing]);

  if (!ctx || ctx.error) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, textAlign: "center" }}>
        <GitFork size={26} strokeWidth={1.5} aria-hidden="true" style={{ color: "var(--text-dim)" }} />
        <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 600 }}>{t("tabBar.worktrees")}</div>
        <div role={ctx?.error ? "alert" : undefined} style={{ color: "var(--text-dim)", fontSize: 11, lineHeight: 1.6, maxWidth: 260 }}>{ctx?.error ?? t("sessionSidebar.gitRepoRootOnlyTitle")}</div>
      </div>
    );
  }

  const closeNew = () => {
    setNewOpen(false);
    setNewBranch("");
    setError(null);
  };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = (name: string) => {
    const branch = name.trim();
    if (!branch) return;
    void run(async () => {
      await ctx.create(branch);
      setNewOpen(false);
      setNewBranch("");
      onSelected?.();
    });
  };

  const handleRemove = (path: string, force: boolean) => void run(async () => {
    // Dirty worktree — ask the user to confirm a force removal.
    setConfirmRemove(await ctx.remove(path, force) === "dirty" ? path : null);
  });

  const handleAutoUpdate = (branch: GitBranch) => void run(async () => {
    const res = await fetch("/api/git/branches", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: ctx.projectRoot, hostId: ctx.hostId, branch: branch.name, autoUpdate: !branch.autoUpdate }),
    });
    const data = await res.json().catch(() => ({})) as { error?: string; code?: string };
    if (!res.ok) throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    await loadBranches(false);
  });

  const treeName = (tree: WorktreeCleanup["removed"][number]) => tree.branch ?? projectLabel(tree.path);
  const keptText = (kept: WorktreeCleanup["kept"]) => t("sessionSidebar.cleanUpKept", {
    worktrees: kept.map((tree) => `${treeName(tree)} (${tree.dirty ? t("sessionSidebar.dirty") : tree.error})`).join(", "),
  });

  const handleClean = (confirmed: WorktreeCleanup | null) => void run(async () => {
    setLeftover(null);
    const found = await ctx.clean(confirmed && confirmed.removed.map((tree) => tree.path));
    if (!confirmed && found.removed.length) {
      setLeftover(found);
      return;
    }
    if (confirmed && found.removed.length) toast.success(t("sessionSidebar.cleanedUp", { worktrees: found.removed.map(treeName).join(", ") }));
    const kept = [...(confirmed?.kept ?? []), ...found.kept];
    if (kept.length) throw new Error(keptText(kept));
    if (!confirmed) toast.info(t("sessionSidebar.cleanUpNone"));
  });

  const foldedCurrent = comparableProjectPath(ctx.currentPath);
  const needle = query.trim().toLowerCase();
  const worktrees = ctx.worktrees.filter((wt) =>
    `${wt.isMain ? t("sessionSidebar.noWorktree") : ""} ${wt.branch ?? projectLabel(wt.path)}`.toLowerCase().includes(needle));
  const others = (listing?.branches ?? []).filter((branch) => !branch.worktree && branch.name.toLowerCase().includes(needle));

  return (
    <div style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", alignItems: "center", flexShrink: 0, paddingRight: 6 }}>
        <label className="picker-search" style={{ flex: 1, minWidth: 0, marginRight: 4 }}>
          <Search size={13} strokeWidth={1.8} color="var(--text-dim)" aria-hidden="true" />
          <input
            type="search"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("sessionSidebar.searchBranches")}
            aria-label={t("sessionSidebar.searchBranches")}
          />
        </label>
        <SidebarIconButton label={t("sessionSidebar.fetchOrigin")} disabled={busy} onClick={() => void run(() => loadBranches(true))}>
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
        </SidebarIconButton>
        {!onSelected && (
          <SidebarIconButton label={t("sessionSidebar.cleanUpWorktrees")} disabled={busy} onClick={() => handleClean(null)}>
            <BrushCleaning size={13} strokeWidth={2} aria-hidden="true" />
          </SidebarIconButton>
        )}
      </div>

      <div className="picker-list" style={{ flex: 1 }}>
        {worktrees.map((wt) => {
          const isCurrent = comparableProjectPath(wt.path) === foldedCurrent;
          const branch = wt.branch === null ? undefined : branches.get(wt.branch);
          if (confirmRemove === wt.path) {
            return (
              <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 8px", borderRadius: "var(--radius-control)", background: "color-mix(in srgb, var(--accent) 6%, transparent)" }}>
                <span style={{ flex: 1, fontSize: 11, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {t("sessionSidebar.uncommittedForceRemove")}
                </span>
                <button
                  onClick={() => handleRemove(wt.path, true)}
                  disabled={busy}
                  style={{ padding: "3px 9px", background: "var(--accent-strong)", border: "none", borderRadius: "var(--radius-control)", color: "var(--on-accent)", fontSize: 11, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
                >
                  {t("sessionSidebar.force")}
                </button>
                <button
                  onClick={() => setConfirmRemove(null)}
                  style={{ padding: "3px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", color: "var(--text-muted)", fontSize: 11, cursor: "pointer", flexShrink: 0 }}
                >
                  {t("sessionSidebar.cancel")}
                </button>
              </div>
            );
          }
          return (
            <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 2 }}>
              <button
                type="button"
                className="picker-row"
                data-active={isCurrent}
                aria-pressed={isCurrent}
                title={wt.path}
                onClick={() => { ctx.select(wt.path); onSelected?.(); }}
                style={{ flex: 1, minWidth: 0 }}
              >
                <span className="picker-check">{isCurrent && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}</span>
                {wt.isMain
                  ? <PathLabel text={t("sessionSidebar.noWorktree")} style={{ flex: 1 }} />
                  : <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={MONO} />}
                <BranchStatus branch={branch} lead={wt.isMain ? wt.branch : null} />
              </button>
              {!wt.isMain && branch?.local && (
                <SidebarIconButton label={t("sessionSidebar.autoUpdate")} active={branch.autoUpdate} disabled={busy} onClick={() => handleAutoUpdate(branch)}>
                  <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
                </SidebarIconButton>
              )}
              {!wt.isMain && !onSelected && (
                <SidebarIconButton label={t("sessionSidebar.removeWorktreeTitle", { path: wt.path })} disabled={busy} onClick={() => handleRemove(wt.path, false)}>
                  <Trash2 size={12} strokeWidth={2} aria-hidden="true" />
                </SidebarIconButton>
              )}
            </div>
          );
        })}

        {others.length > 0 && <div className="picker-group-label">{t("sessionSidebar.branches")}</div>}
        {others.slice(0, MAX_BRANCH_ROWS).map((branch) => (
          <button
            key={branch.name}
            type="button"
            className="picker-row"
            disabled={busy}
            title={t("sessionSidebar.createWorktreeFor", { branch: branch.name })}
            onClick={() => handleCreate(branch.name)}
          >
            <span className="picker-check" style={{ color: "var(--text-dim)" }}><Plus size={11} strokeWidth={2.4} aria-hidden="true" /></span>
            <PathLabel text={branch.local ? branch.name : `origin/${branch.name}`} style={MONO} />
            <BranchStatus branch={branch} />
          </button>
        ))}
        {others.length > MAX_BRANCH_ROWS && <div className="picker-empty">{t("sessionSidebar.moreBranches", { count: others.length - MAX_BRANCH_ROWS })}</div>}
        {worktrees.length === 0 && others.length === 0 && <div className="picker-empty">{t("sessionSidebar.noBranchMatches")}</div>}
      </div>

      {!newOpen ? (
        <button
          onClick={() => {
            setNewOpen(true);
            setError(null);
            setTimeout(() => newInputRef.current?.focus(), 0);
          }}
          title={t("sessionSidebar.newWorktreeTitle")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            width: "100%",
            flexShrink: 0,
            padding: "8px 10px",
            background: "none",
            border: "none",
            borderTop: "1px solid var(--border)",
            color: "var(--text-muted)",
            cursor: "pointer",
            textAlign: "left",
            fontSize: 11,
          }}
        >
          <Plus size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span>{t("sessionSidebar.newWorktree")}</span>
        </button>
      ) : (
        <div style={{ flexShrink: 0, padding: "6px 8px", borderTop: "1px solid var(--border)" }}>
          <input
            ref={newInputRef}
            value={newBranch}
            onChange={(e) => {
              setNewBranch(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleCreate(newBranch);
              }
              if (e.key === "Escape") closeNew();
            }}
            placeholder={t("sessionSidebar.branchNamePlaceholder")}
            aria-label={t("sessionSidebar.newWorktreeTitle")}
            style={{
              width: "100%",
              fontSize: 11,
              fontFamily: "var(--font-mono)",
              padding: "5px 8px",
              border: "1px solid var(--accent)",
              borderRadius: "var(--radius-control)",
              outline: "none",
              background: "var(--bg)",
              color: "var(--text)",
              boxSizing: "border-box",
            }}
          />
          <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
            <button
              onClick={() => handleCreate(newBranch)}
              disabled={busy || !newBranch.trim()}
              style={{
                flex: 1,
                padding: "4px 0",
                background: "var(--accent-strong)",
                border: "none",
                borderRadius: "var(--radius-control)",
                color: "var(--on-accent)",
                fontSize: 11,
                fontWeight: 600,
                cursor: busy || !newBranch.trim() ? "not-allowed" : "pointer",
                opacity: busy || !newBranch.trim() ? 0.65 : 1,
              }}
            >
              {busy ? t("sessionSidebar.creating") : t("sessionSidebar.create")}
            </button>
            <button
              onClick={closeNew}
              style={{
                flex: 1,
                padding: "4px 0",
                background: "var(--bg-hover)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-control)",
                color: "var(--text-muted)",
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              {t("sessionSidebar.cancel")}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div role="alert" style={{
          flexShrink: 0,
          padding: "5px 10px 8px",
          color: "var(--accent)",
          fontSize: 11,
          lineHeight: 1.35,
          overflowWrap: "anywhere",
        }}>
          {error}
        </div>
      )}
      <ConfirmDialog
        open={leftover !== null}
        onOpenChange={(open) => { if (!open) setLeftover(null); }}
        title={t("sessionSidebar.cleanUpTitle")}
        description={[t("sessionSidebar.cleanUpConfirm"), leftover?.removed.map((tree) => tree.branch ?? tree.path).join("\n"), leftover?.kept.length ? keptText(leftover.kept) : ""].filter(Boolean).join("\n\n")}
        confirmLabel={t("sessionSidebar.cleanUpAction", { count: leftover?.removed.length ?? 0 })}
        cancelLabel={t("sessionSidebar.cancel")}
        danger
        onConfirm={() => handleClean(leftover)}
      />
    </div>
  );
}

export function WorktreePicker({ ctx, ...trigger }: { ctx: WorktreeContext } & Pick<ComponentPropsWithoutRef<"button">, "aria-label" | "aria-describedby">) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const folded = comparableProjectPath(ctx.currentPath);
  const current = ctx.worktrees.find((wt) => comparableProjectPath(wt.path) === folded);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger {...trigger} className="themed-select-trigger workspace-select-trigger">
        <span className="themed-select-value">
          {!current || current.isMain ? t("sessionSidebar.noWorktree") : current.branch ?? projectLabel(current.path)}
        </span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} style={{ zIndex: 1100 }}>
          <Popover.Popup
            className="picker-panel"
            aria-label={t("sessionSidebar.switchWorktree")}
            style={{
              display: "flex",
              flexDirection: "column",
              width: "max(320px, var(--anchor-width))",
              maxWidth: "calc((100vw - 16px) / var(--ui-scale))",
              height: "min(420px, calc(var(--available-height) / var(--ui-scale) - 8px))",
              outline: "none",
            }}
          >
            <WorktreesPanel ctx={ctx} onSelected={() => setOpen(false)} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
