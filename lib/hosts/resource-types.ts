export interface HostDisk {
  path: string;
  totalBytes: number;
  availableBytes: number;
}

export interface HostResources {
  sampledAt: number;
  hostname: string;
  platform: string;
  arch: string;
  release: string;
  uptimeSeconds: number;
  cpuModel: string;
  cpuCount: number;
  cpuPercent: number | null;
  loadAverage: number[];
  memoryTotalBytes: number;
  memoryAvailableBytes: number;
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
  cgroupMemoryLimitBytes: number | null;
  cgroupMemoryUsedBytes: number | null;
  disks: HostDisk[];
}

export const MAX_HOST_DISKS = 8;
