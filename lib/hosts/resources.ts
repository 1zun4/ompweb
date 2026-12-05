import { type StatsFs } from "node:fs";
import { readFile, statfs } from "node:fs/promises";
import { arch, cpus, freemem, homedir, hostname, loadavg, platform, release, totalmem, uptime, type CpuInfo } from "node:os";
import { parse, posix } from "node:path";
import { resolveCgroupDirectories } from "./capacity";
import { getAgentDir } from "../omp/paths";
import { MAX_HOST_DISKS, type HostDisk, type HostResources } from "./resource-types";

interface CpuTimes { busy: number; idle: number }

export function cpuTimes(list: CpuInfo[], os = process.platform): CpuTimes {
  let busy = 0, idle = 0;
  for (const { times } of list) {
    busy += times.user + times.nice + times.sys + (os === "win32" ? 0 : times.irq);
    idle += times.idle;
  }
  return { busy, idle };
}

export function cpuPercent(previous: CpuTimes | null, current: CpuTimes): number | null {
  if (!previous) return null;
  const busy = current.busy - previous.busy;
  const total = busy + current.idle - previous.idle;
  if (!(total > 0) || busy < 0) return null;
  return Math.min(100, (busy / total) * 100);
}

export function parseMeminfo(text: string): Record<string, number> {
  const values: Record<string, number> = {};
  for (const match of text.matchAll(/^(\w+):\s+(\d+) kB$/gm)) values[match[1]] = Number(match[2]) * 1024;
  return values;
}

export function cgroupMemory(limits: { max?: string; current?: string }[]): { limit: number; used: number } | null {
  let best: { limit: number; used: number } | null = null;
  for (const { max, current } of limits) {
    const limit = Number(max?.trim());
    const used = Number(current?.trim());
    if (!/^\d+$/.test(max?.trim() ?? "") || !Number.isSafeInteger(limit) || !Number.isSafeInteger(used)) continue;
    if (!best || limit < best.limit) best = { limit, used };
  }
  return best;
}

async function optional(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

async function linuxCgroupMemory(): Promise<{ limit: number; used: number } | null> {
  const [cgroup, mountInfo] = await Promise.all([optional("/proc/self/cgroup"), optional("/proc/self/mountinfo")]);
  if (!cgroup || !mountInfo) return null;
  const directories = resolveCgroupDirectories(cgroup, mountInfo);
  if (!directories) return null;
  return cgroupMemory(await Promise.all(directories.map(async (directory) => ({
    max: await optional(posix.join(directory, "memory.max")),
    current: await optional(posix.join(directory, "memory.current")),
  }))));
}

export async function disks(paths: string[], read: (path: string) => Promise<StatsFs> = statfs): Promise<HostDisk[]> {
  const seen = new Set<string>();
  const found: HostDisk[] = [];
  for (const path of paths) {
    try {
      const fs = await read(path);
      const key = `${fs.type}:${fs.bsize}:${fs.blocks}:${fs.bfree}:${fs.files}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ path, totalBytes: fs.blocks * fs.bsize, availableBytes: fs.bavail * fs.bsize });
    } catch {
      continue;
    }
    if (found.length === MAX_HOST_DISKS) break;
  }
  return found;
}

let previousCpu: CpuTimes | null = null;

export async function sampleHostResources(): Promise<HostResources> {
  const cpuList = cpus();
  const current = cpuTimes(cpuList);
  const percent = cpuPercent(previousCpu, current);
  previousCpu = current;
  const agentDir = getAgentDir();
  const linux = process.platform === "linux";
  const [meminfo, cgroup, diskList] = await Promise.all([
    linux ? optional("/proc/meminfo").then((text) => text ? parseMeminfo(text) : null) : null,
    linux ? linuxCgroupMemory().catch(() => null) : null,
    disks([agentDir, homedir(), parse(agentDir).root]),
  ]);
  const memoryTotal = meminfo?.MemTotal ?? totalmem();
  return {
    sampledAt: Date.now(),
    hostname: hostname(),
    platform: platform(),
    arch: arch(),
    release: release(),
    uptimeSeconds: Math.round(uptime()),
    cpuModel: cpuList[0]?.model.trim() ?? "",
    cpuCount: cpuList.length,
    cpuPercent: percent,
    loadAverage: process.platform === "win32" ? [] : loadavg(),
    memoryTotalBytes: memoryTotal,
    memoryAvailableBytes: Math.min(memoryTotal, meminfo?.MemAvailable ?? freemem()),
    swapTotalBytes: meminfo?.SwapTotal ?? null,
    swapFreeBytes: meminfo?.SwapFree ?? null,
    cgroupMemoryLimitBytes: cgroup && cgroup.limit < memoryTotal ? cgroup.limit : null,
    cgroupMemoryUsedBytes: cgroup && cgroup.limit < memoryTotal ? cgroup.used : null,
    disks: diskList,
  };
}
