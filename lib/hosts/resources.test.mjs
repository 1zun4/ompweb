import assert from "node:assert/strict";
import test from "node:test";

const { cgroupMemory, cpuPercent, cpuTimes, disks, mountDevice, parseMeminfo, sampleHostResources } = await import("./resources.ts");
const { decodeUp, encodeLine } = await import("./link-protocol.ts");
const { fullestDisk, isHostLow, memoryUsage } = await import("../../components/HostResources.tsx");

const GiB = 1024 ** 3;
const sample = (overrides = {}) => ({
  sampledAt: 1, hostname: "box", platform: "linux", arch: "x64", release: "6.1", uptimeSeconds: 60,
  cpuModel: "cpu", cpuCount: 4, cpuPercent: 12.5, loadAverage: [0.5, 0.4, 0.3],
  memoryTotalBytes: 16 * GiB, memoryAvailableBytes: 8 * GiB, swapTotalBytes: 0, swapFreeBytes: 0,
  cgroupMemoryLimitBytes: null, cgroupMemoryUsedBytes: null,
  disks: [{ path: "/", totalBytes: 100 * GiB, availableBytes: 50 * GiB }],
  ...overrides,
});

test("cpu percent comes from the interval between two samples, never the first", () => {
  const cpu = (user, idle) => ({ model: "x", speed: 1, times: { user, nice: 0, sys: 0, idle, irq: 0 } });
  const first = cpuTimes([cpu(100, 900)]);
  assert.equal(cpuPercent(null, first), null);
  assert.equal(cpuPercent(first, cpuTimes([cpu(150, 950)])), 50);
  assert.equal(cpuPercent(first, first), null);
});

test("meminfo and cgroup memory parse; an unlimited cgroup is no limit", () => {
  const info = parseMeminfo("MemTotal:       1024 kB\nMemAvailable:    512 kB\nSwapTotal:         0 kB\n");
  assert.deepEqual(info, { MemTotal: 1024 * 1024, MemAvailable: 512 * 1024, SwapTotal: 0 });
  assert.equal(cgroupMemory([{ max: "max\n", current: "10\n" }]), null);
  assert.deepEqual(cgroupMemory([{ max: "200\n", current: "10\n" }, { max: "100\n", current: "90\n" }]), { limit: 100, used: 90 });
});

test("a live sample reports memory and the agent directory's disk", async () => {
  const r = await sampleHostResources();
  assert.ok(r.memoryTotalBytes > 0 && r.memoryAvailableBytes <= r.memoryTotalBytes);
  assert.ok(r.cpuCount > 0);
  assert.ok(r.disks.length > 0 && r.disks.every((d) => d.availableBytes <= d.totalBytes));
  assert.deepEqual(decodeUp(encodeLine({ type: "resources", sample: r }).trim()), { type: "resources", sample: r });
});

test("a malformed report is refused; available never exceeds total", () => {
  const decode = (s) => decodeUp(encodeLine({ type: "resources", sample: s }).trim());
  assert.throws(() => decode(sample({ cpuPercent: 101 })));
  assert.throws(() => decode(sample({ memoryTotalBytes: -1 })));
  assert.throws(() => decode(sample({ disks: Array.from({ length: 9 }, () => sample().disks[0]) })));
  assert.equal(decode(sample({ memoryAvailableBytes: 32 * GiB })).sample.memoryAvailableBytes, 16 * GiB);
});

test("a full disk or exhausted memory marks the host low; a container limit wins over the machine", () => {
  assert.equal(isHostLow(sample()), false);
  assert.equal(isHostLow(sample({ disks: [...sample().disks, { path: "/data", totalBytes: 10 * GiB, availableBytes: 0.5 * GiB }] })), true);
  assert.deepEqual(fullestDisk(sample({ disks: [{ path: "/", totalBytes: 10, availableBytes: 9 }, { path: "/d", totalBytes: 10, availableBytes: 1 }] })), { used: 9, total: 10 });
  assert.equal(isHostLow(sample({ memoryAvailableBytes: 0.5 * GiB })), true);
  const capped = sample({ cgroupMemoryLimitBytes: 4 * GiB, cgroupMemoryUsedBytes: 3.9 * GiB });
  assert.deepEqual(memoryUsage(capped), { used: 3.9 * GiB, total: 4 * GiB });
  assert.equal(isHostLow(capped), true);
});

test("disks are one per filesystem identity, whatever their counters say", async () => {
  const fs = (blocks, bfree) => ({ type: 0x9123683e, bsize: 4096, blocks, bfree, bavail: bfree, files: 0, ffree: 0 });
  const table = { "/": [fs(1000, 600), "0:27"], "/home/u": [fs(1000, 599), "0:27"], "/tmp": [fs(1000, 600), "0:40"], "/gone": null };
  const read = async (path) => { if (!table[path]) throw new Error("ENOENT"); return table[path][0]; };
  const identify = async (path) => { if (!table[path]) throw new Error("ENOENT"); return table[path][1]; };
  assert.deepEqual((await disks(["/tmp", "/home/u", "/", "/gone"], read, identify)).map((d) => d.path), ["/tmp", "/home/u"]);
});

test("a path's filesystem is its deepest mount's superblock; btrfs subvolumes share one", () => {
  const info = [
    "29 1 0:27 /@ / rw,relatime shared:1 - btrfs /dev/nvme0n1p2 rw",
    "30 29 0:27 /@home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p2 rw",
    "31 29 0:40 / /tmp rw shared:3 - tmpfs tmpfs rw",
    "32 29 0:41 / /mnt/my\\040disk rw shared:4 - tmpfs tmpfs rw",
  ].join("\n");
  assert.equal(mountDevice("/home/u/.omp/agent", info), "0:27");
  assert.equal(mountDevice("/", info), "0:27");
  assert.equal(mountDevice("/tmp/x", info), "0:40");
  assert.equal(mountDevice("/tmpfoo", info), "0:27");
  assert.equal(mountDevice("/mnt/my disk/a", info), "0:41");
});
