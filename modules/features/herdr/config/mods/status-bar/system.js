// This computer's CPU, GPU, temperature, memory, and root disk usage (Linux): nothing kept running.

import { exec } from "herdr";

// Seconds each CPU reading averages over; the status bar samples a little less often than this.
export const WINDOW = 4;
// Disk changes slowly; avoid spawning df on every 5s sample.
const DISK_EVERY = 60_000;
let diskCache = { at: 0, disk: null, usedGb: 0, totalGb: 0 };
// Cache GPU probe misses so hosts without nvidia-smi/sysfs don't shell out every 5s.
const GPU_RETRY_MISS = 60_000;
let gpuMissAt = 0;

async function readDisk() {
  if (Date.now() - diskCache.at < DISK_EVERY) return diskCache;
  const r = await exec("df", ["-Pk", "/"], { timeout: 5_000 }).catch(() => null);
  const next = { ...diskCache, at: Date.now() };
  if (r?.code === 0) {
    const cols = (r.stdout.trim().split("\n")[1] ?? "").trim().split(/\s+/);
    const totalKb = Number(cols[1]) || 0, usedKb = Number(cols[2]) || 0;
    if (totalKb > 0) {
      next.disk = Math.max(0, Math.min(100, Math.round((usedKb / totalKb) * 100)));
      next.usedGb = usedKb / (1024 * 1024);
      next.totalGb = totalKb / (1024 * 1024);
    }
  }
  diskCache = next;
  return diskCache;
}

const GPU_SYSFS_SCRIPT = `
for card in /sys/class/drm/card*/device; do
  [ -r "$card/gpu_busy_percent" ] || continue
  busy=$(cat "$card/gpu_busy_percent" 2>/dev/null || echo "")
  [ -n "$busy" ] || continue
  vused=$(cat "$card/mem_info_vram_used" 2>/dev/null || echo 0)
  vtot=$(cat "$card/mem_info_vram_total" 2>/dev/null || echo 0)
  gtemp=0
  for h in "$card"/hwmon/hwmon*; do
    [ -r "$h/temp1_input" ] && { gtemp=$(cat "$h/temp1_input" 2>/dev/null || echo 0); break; }
  done
  printf '%s %s %s %s\\n' "$busy" "$vused" "$vtot" "$gtemp"
  exit 0
done
exit 1
`;

async function readGpu() {
  if (gpuMissAt && Date.now() - gpuMissAt < GPU_RETRY_MISS) return null;
  const nv = await exec(
    "nvidia-smi",
    ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
    { timeout: 3_000 },
  ).catch(() => null);
  if (nv?.code === 0 && nv.stdout.trim()) {
    const line = nv.stdout.trim().split("\n")[0];
    const parts = line.split(",").map((s) => s.trim());
    const util = Number(parts[1]);
    if (Number.isFinite(util)) {
      const usedMb = Number(parts[2]) || 0;
      const totalMb = Number(parts[3]) || 0;
      const temp = Number(parts[4]);
      gpuMissAt = 0;
      return {
        gpu: Math.max(0, Math.min(100, Math.round(util))),
        gpuName: parts[0] || "GPU",
        gpuTemp: Number.isFinite(temp) && temp > 0 ? Math.round(temp) : null,
        vramUsedGb: totalMb > 0 ? usedMb / 1024 : null,
        vramTotalGb: totalMb > 0 ? totalMb / 1024 : null,
        vramPct: totalMb > 0 ? Math.max(0, Math.min(100, Math.round((usedMb / totalMb) * 100))) : null,
      };
    }
  }
  const sysfs = await exec("sh", ["-c", GPU_SYSFS_SCRIPT], { timeout: 2_000 }).catch(() => null);
  if (sysfs?.code === 0 && sysfs.stdout.trim()) {
    const [busyRaw, vUsedRaw, vTotRaw, gTempRaw] = sysfs.stdout.trim().split(/\s+/);
    const util = Number(busyRaw);
    if (Number.isFinite(util)) {
      const vUsed = Number(vUsedRaw) || 0;
      const vTot = Number(vTotRaw) || 0;
      const gTempMilli = Number(gTempRaw) || 0;
      gpuMissAt = 0;
      return {
        gpu: Math.max(0, Math.min(100, Math.round(util))),
        gpuName: "GPU",
        gpuTemp: gTempMilli > 0 ? Math.round(gTempMilli / 1000) : null,
        vramUsedGb: vTot > 0 ? vUsed / (1024 ** 3) : null,
        vramTotalGb: vTot > 0 ? vTot / (1024 ** 3) : null,
        vramPct: vTot > 0 ? Math.max(0, Math.min(100, Math.round((vUsed / vTot) * 100))) : null,
      };
    }
  }
  gpuMissAt = Date.now();
  return null;
}

const SCRIPT = `
read -r _ u1 n1 s1 i1 w1 q1 sq1 st1 _ < /proc/stat
sleep "$1"
read -r _ u2 n2 s2 i2 w2 q2 sq2 st2 _ < /proc/stat
tot1=$((u1 + n1 + s1 + i1 + w1 + q1 + sq1 + st1))
tot2=$((u2 + n2 + s2 + i2 + w2 + q2 + sq2 + st2))
idl1=$((i1 + w1))
idl2=$((i2 + w2))
dt=$((tot2 - tot1))
di=$((idl2 - idl1))
mem_total=0
mem_avail=0
while read -r k v _; do
  case "$k" in
    MemTotal:) mem_total=$v ;;
    MemAvailable:) mem_avail=$v ;;
  esac
done < /proc/meminfo
psi=0
if [ -r /proc/pressure/memory ]; then
  while read -r kind a10 _; do
    if [ "$kind" = "some" ]; then psi="\${a10#avg10=}"; break; fi
  done < /proc/pressure/memory
fi
cpu_temp=0
for h in /sys/class/hwmon/hwmon*; do
  [ -r "$h/name" ] || continue
  case "$(cat "$h/name" 2>/dev/null)" in
    k10temp|zenpower)
      cpu_temp=$(cat "$h/temp1_input" 2>/dev/null || echo 0)
      break
      ;;
    coretemp)
      for f in "$h"/temp*_input; do
        if [ "$(cat "\${f%_input}_label" 2>/dev/null)" = "Package id 0" ]; then
          cpu_temp=$(cat "$f" 2>/dev/null || echo 0)
          break
        fi
      done
      [ "$cpu_temp" = "0" ] && cpu_temp=$(cat "$h/temp1_input" 2>/dev/null || echo 0)
      break
      ;;
  esac
done
if [ "$cpu_temp" = "0" ]; then
  for z in /sys/class/thermal/thermal_zone*; do
    if [ "$(cat "$z/type" 2>/dev/null)" = "x86_pkg_temp" ]; then
      cpu_temp=$(cat "$z/temp" 2>/dev/null || echo 0)
      break
    fi
  done
fi
printf '%s %s %s %s %s %s\\n' "$dt" "$di" "$mem_total" "$mem_avail" "$psi" "$cpu_temp"
`;

// As fine as the meter shows; anything finer would make every reading look new.
const tenth = (gb) => (gb === null ? null : Math.round(gb * 10) / 10);

export async function sample() {
  const diskPromise = readDisk();
  const gpuPromise = readGpu();
  const r = await exec("sh", ["-c", SCRIPT, "sh", String(WINDOW)], { timeout: (WINDOW + 5) * 1000 });
  if (r.code !== 0) throw new Error("proc sampling failed");
  const [dt, di, memTotalKb, memAvailKb, psiRaw, cpuTempRaw] = r.stdout.trim().split(/\s+/);
  const dTotal = Number(dt), dIdle = Number(di), totalKb = Number(memTotalKb), availKb = Number(memAvailKb);
  if (!dTotal || !totalKb) throw new Error("proc gave no reading");
  const cpu = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
  const cpuTempMilli = Number(cpuTempRaw) || 0;
  const cpuTemp = cpuTempMilli > 0 ? Math.round(cpuTempMilli / 100) / 10 : null;
  const usedKb = Math.max(0, totalKb - availKb);
  const ram = Math.max(0, Math.min(100, Math.round((usedKb / totalKb) * 100)));
  const psi = Number(psiRaw) || 0;
  // Map PSI some avg10 / usage onto 1 (normal), 2 (high), 4 (critical) to match the status bar thresholds.
  const pressure = psi >= 25 || ram >= 90 ? 4 : psi >= 5 || ram >= 75 ? 2 : 1;
  const [disk, gpuInfo] = await Promise.all([diskPromise, gpuPromise]);
  return {
    cpu,
    cpuTemp,
    gpu: gpuInfo?.gpu ?? null,
    gpuName: gpuInfo?.gpuName ?? null,
    gpuTemp: gpuInfo?.gpuTemp ?? null,
    vramUsedGb: tenth(gpuInfo?.vramUsedGb ?? null),
    vramTotalGb: tenth(gpuInfo?.vramTotalGb ?? null),
    vramPct: gpuInfo?.vramPct ?? null,
    ram,
    disk: disk.disk,
    usedGb: tenth(usedKb / (1024 * 1024)),
    totalGb: tenth(totalKb / (1024 * 1024)),
    diskUsedGb: tenth(disk.usedGb),
    diskTotalGb: tenth(disk.totalGb),
    pressure,
  };
}
