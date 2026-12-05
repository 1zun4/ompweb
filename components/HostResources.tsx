"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Server, TriangleAlert } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { HostResourcesRow } from "@/lib/hosts/hub";
import type { HostResources } from "@/lib/hosts/resource-types";
import { usageTone } from "./AppShell-provider-usage";
import { HOST_STATUS_COLOR, hostName } from "./host-status";
import { Dialog, DialogContent, DialogTitle } from "./ui/primitives";

const COLLAPSED_STORAGE_KEY = "omp-web:host-resources-collapsed";
const WARN_PERCENT = 90;

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return days > 0 ? `${days}d ${hours}h ${minutes}m` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function Bar({ percent, tone }: { percent: number; tone: string }) {
  return (
    <span style={{ position: "relative", flex: 1, minWidth: 14, height: 3, borderRadius: 2, background: "var(--border)" }}>
      <span style={{ position: "absolute", inset: 0, width: `${Math.min(100, Math.max(0, percent))}%`, background: tone, borderRadius: 2 }} />
    </span>
  );
}

const percentOf = (used: number, total: number) => total > 0 ? (used / total) * 100 : 0;

/** Memory in use: the container's cgroup when it is capped below the machine, else the machine's. */
export function memoryUsage(r: HostResources): { used: number; total: number } {
  return r.cgroupMemoryLimitBytes !== null && r.cgroupMemoryUsedBytes !== null
    ? { used: r.cgroupMemoryUsedBytes, total: r.cgroupMemoryLimitBytes }
    : { used: r.memoryTotalBytes - r.memoryAvailableBytes, total: r.memoryTotalBytes };
}

/** The fullest disk, which is the one about to run out. */
export function fullestDisk(r: HostResources): { used: number; total: number } | null {
  let fullest: { used: number; total: number } | null = null;
  for (const disk of r.disks) {
    const used = disk.totalBytes - disk.availableBytes;
    if (!fullest || percentOf(used, disk.totalBytes) > percentOf(fullest.used, fullest.total)) fullest = { used, total: disk.totalBytes };
  }
  return fullest;
}

export function isHostLow(r: HostResources): boolean {
  const memory = memoryUsage(r);
  const disk = fullestDisk(r);
  return percentOf(memory.used, memory.total) >= WARN_PERCENT || (disk !== null && percentOf(disk.used, disk.total) >= WARN_PERCENT);
}

/** Every host's latest resource report, polled while the tab is visible. */
export function useHostResources(intervalMs = 5_000): { hosts: HostResourcesRow[] | null; failed: boolean } {
  const [state, setState] = useState<{ hosts: HostResourcesRow[] | null; failed: boolean }>({ hosts: null, failed: false });
  useEffect(() => {
    let timer: number | undefined;
    let controller: AbortController | null = null;
    const load = async () => {
      window.clearTimeout(timer);
      controller?.abort();
      if (document.visibilityState !== "visible") return;
      const current = new AbortController();
      controller = current;
      try {
        const response = await fetch("/api/hosts/resources", { signal: current.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { hosts?: HostResourcesRow[] };
        if (Array.isArray(data.hosts)) setState({ hosts: data.hosts, failed: false });
      } catch {
        if (current.signal.aborted) return;
        setState((previous) => ({ ...previous, failed: true }));
      }
      timer = window.setTimeout(() => void load(), intervalMs);
    };
    void load();
    const onVisibility = () => void load();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);
  return state;
}

function Meter({ label, used, total }: { label: string; used: number; total: number }) {
  const percent = Math.round(percentOf(used, total));
  const tone = usageTone(percent);
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
      <span style={{ fontSize: 9, fontWeight: 700, color: "var(--text-dim)", letterSpacing: "0.04em", flexShrink: 0 }}>{label}</span>
      <Bar percent={percent} tone={tone} />
      <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, fontWeight: 700, color: tone, fontVariantNumeric: "tabular-nums", flexShrink: 0, minWidth: 25, textAlign: "right" }}>{percent}%</span>
    </span>
  );
}

function SummaryMeters({ resources, t }: { resources: HostResources; t: Translate }) {
  const memory = memoryUsage(resources);
  const disk = fullestDisk(resources);
  return (
    <span className="host-resources-meters">
      {resources.cpuPercent === null ? <span /> : <Meter label={t("hostResources.cpuShort")} used={resources.cpuPercent} total={100} />}
      <Meter label={t("hostResources.memoryShort")} used={memory.used} total={memory.total} />
      {disk ? <Meter label={t("hostResources.diskShort")} used={disk.used} total={disk.total} /> : <span />}
    </span>
  );
}

function unavailableText(t: Translate, row: HostResourcesRow): string {
  return row.status === "offline" ? t("hostResources.offline") : t("hostResources.notReported");
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="host-resources-row">
      <dt style={{ fontSize: 12, color: "var(--text-muted)" }}>{label}</dt>
      <dd style={{ margin: 0, minWidth: 0, fontSize: 12.5, color: "var(--text)", overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

function Usage({ used, total, t }: { used: number; total: number; t: Translate }) {
  const percent = percentOf(used, total);
  const tone = usageTone(percent);
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontVariantNumeric: "tabular-nums" }}>
        <span style={{ color: tone, fontWeight: 700 }}>{percent.toFixed(1)}%</span>{" "}
        {t("hostResources.usedOf", { used: formatBytes(used), total: formatBytes(total) })}
      </span>
      <span style={{ display: "flex", height: 6, alignItems: "center" }}><Bar percent={percent} tone={tone} /></span>
    </span>
  );
}

function ResourceDetails({ resources, t }: { resources: HostResources; t: Translate }) {
  const r = resources;
  const swapUsed = r.swapTotalBytes !== null && r.swapFreeBytes !== null ? r.swapTotalBytes - r.swapFreeBytes : null;
  const machineUsed = r.memoryTotalBytes - r.memoryAvailableBytes;
  return (
    <dl style={{ margin: 0, display: "flex", flexDirection: "column", gap: 10 }}>
      <DetailRow label={t("hostResources.cpu")}>
        {r.cpuPercent === null ? t("hostResources.measuring") : (
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ color: usageTone(r.cpuPercent), fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{r.cpuPercent.toFixed(1)}%</span>
            <span style={{ display: "flex", height: 6, alignItems: "center" }}><Bar percent={r.cpuPercent} tone={usageTone(r.cpuPercent)} /></span>
          </span>
        )}
      </DetailRow>
      <DetailRow label={t("hostResources.processors")}>{t("hostResources.processorsValue", { count: r.cpuCount, model: r.cpuModel || "?" })}</DetailRow>
      {r.loadAverage.length > 0 && (
        <DetailRow label={t("hostResources.loadAverage")}>
          <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>{r.loadAverage.map((n) => n.toFixed(2)).join("  ")}</span>
        </DetailRow>
      )}
      <DetailRow label={t("hostResources.memory")}><Usage used={machineUsed} total={r.memoryTotalBytes} t={t} /></DetailRow>
      {r.cgroupMemoryLimitBytes !== null && r.cgroupMemoryUsedBytes !== null && (
        <DetailRow label={t("hostResources.containerMemory")}><Usage used={r.cgroupMemoryUsedBytes} total={r.cgroupMemoryLimitBytes} t={t} /></DetailRow>
      )}
      {r.swapTotalBytes !== null && swapUsed !== null && (
        <DetailRow label={t("hostResources.swap")}>
          {r.swapTotalBytes === 0 ? t("hostResources.none") : <Usage used={swapUsed} total={r.swapTotalBytes} t={t} />}
        </DetailRow>
      )}
      {r.disks.length === 0 ? <DetailRow label={t("hostResources.disk")}>{t("hostResources.notReportedShort")}</DetailRow> : r.disks.map((disk) => (
        <DetailRow key={disk.path} label={t("hostResources.diskAt", { path: disk.path })}>
          <Usage used={disk.totalBytes - disk.availableBytes} total={disk.totalBytes} t={t} />
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("hostResources.free", { free: formatBytes(disk.availableBytes) })}</span>
        </DetailRow>
      ))}
      <DetailRow label={t("hostResources.hostname")}>{r.hostname}</DetailRow>
      <DetailRow label={t("hostResources.system")}>{`${r.platform} ${r.release} (${r.arch})`}</DetailRow>
      <DetailRow label={t("hostResources.uptime")}>{formatUptime(r.uptimeSeconds)}</DetailRow>
    </dl>
  );
}

/** One host's full resource overview; follows the live reports while open. */
export function HostResourcesDialog({ hostId, onClose }: { hostId: string; onClose: () => void }) {
  const { t } = useI18n();
  const { hosts, failed } = useHostResources();
  const row = hosts?.find((host) => host.id === hostId) ?? null;
  const name = row ? hostName(t, row) : "";
  const title = t("hostResources.dialogTitle", { host: name });
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent ariaLabel={title} className="host-resources-dialog" style={{ width: 560, maxWidth: "min(94vw, 560px)", maxHeight: "86vh", overflowY: "auto", padding: 22 }}>
        <DialogTitle>{title}</DialogTitle>
        {row && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, fontSize: 12, color: "var(--text-muted)" }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: HOST_STATUS_COLOR[row.status] }} />
            {row.resources && row.ageMs !== null ? t("hostResources.updated", { seconds: Math.round(row.ageMs / 1000) }) : unavailableText(t, row)}
          </div>
        )}
        {!hosts ? <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>{failed ? t("hostResources.loadFailed") : t("hostResources.loading")}</p>
          : !row ? <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>{t("hostResources.unknownHost")}</p>
            : row.resources ? <ResourceDetails resources={row.resources} t={t} /> : null}
      </DialogContent>
    </Dialog>
  );
}

/** Sidebar section: CPU, memory and the fullest disk of every host; a row opens its full overview. */
export function HostResourcesBar() {
  const { t } = useI18n();
  const { hosts, failed } = useHostResources();
  const [open, setOpen] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(true);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === "false") setCollapsed(false);
    } catch {
      // Storage unavailable: keep the collapsed default.
    }
  }, []);
  const low = hosts?.some((row) => row.resources && isHostLow(row.resources)) ?? false;
  const title = t("hostResources.title");
  return (
    <section aria-label={title} style={{ display: "flex", flexDirection: "column", gap: 2, padding: "8px 8px 6px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)", flexShrink: 0, minHeight: 0, maxHeight: "30vh" }}>
      <button
        type="button"
        className="ui-focus-ring"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => {
          try {
            window.localStorage.setItem(COLLAPSED_STORAGE_KEY, String(!value));
          } catch {
            // The preference still applies for this page load.
          }
          return !value;
        })}
        style={{ display: "flex", alignItems: "center", gap: 7, minHeight: 26, padding: "0 4px", minWidth: 0, background: "none", border: "none", cursor: "pointer", textAlign: "left" }}
      >
        <ChevronRight size={11} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)", transform: collapsed ? "none" : "rotate(90deg)", transition: "transform var(--dur-med) var(--ease-out-warm)" }} />
        <Server size={13} strokeWidth={2} aria-hidden="true" style={{ color: "var(--accent)", flexShrink: 0 }} />
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
        {low && <TriangleAlert size={13} strokeWidth={2} aria-label={t("hostResources.lowWarning")} style={{ marginLeft: "auto", color: "var(--status-error)", flexShrink: 0 }} />}
        {!hosts && <span style={{ marginLeft: "auto", fontSize: 10, fontFamily: "var(--font-mono)", color: "var(--text-dim)", fontWeight: 600 }}>{failed ? t("hostResources.unavailable") : t("hostResources.loading")}</span>}
      </button>
      {hosts && (
        <div className={`accordion-flow${!collapsed ? " is-open" : ""}`} aria-hidden={collapsed} inert={collapsed} style={{ minHeight: 0, flexShrink: 1 }}>
          <div className="accordion-flow-inner" style={{ display: "flex", flexDirection: "column", maxHeight: "calc(30vh - 40px)" }}>
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2, minHeight: 0, overflowY: "auto" }}>
              {hosts.map((row) => {
                const name = hostName(t, row);
                return (
                  <li key={row.id}>
                    <button
                      type="button"
                      className="ui-focus-ring host-resources-host"
                      aria-label={t("hostResources.openFor", { host: name })}
                      onClick={() => setOpen(row.id)}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: "50%", flexShrink: 0, background: HOST_STATUS_COLOR[row.status] }} />
                        <span style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
                      </span>
                      {row.resources ? <SummaryMeters resources={row.resources} t={t} />
                        : <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{unavailableText(t, row)}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
      {open && <HostResourcesDialog hostId={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
