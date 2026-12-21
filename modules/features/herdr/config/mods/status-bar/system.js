// This computer's CPU, temperature, memory, and root disk usage (Linux): nothing kept running.

import { exec } from "herdr";

// Seconds each CPU reading averages over; the status bar samples a little less often than this.
export const WINDOW = 4;
// Disk changes slowly; avoid spawning df on every 5s sample.
const DISK_EVERY = 60_000;
let diskCache = { at: 0, disk: null, usedGb: 0, totalGb: 0 };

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

export async function sample() {
  const diskPromise = readDisk();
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
  const disk = await diskPromise;
  return {
    cpu,
    cpuTemp,
    ram,
    disk: disk.disk,
    usedGb: usedKb / (1024 * 1024),
    totalGb: totalKb / (1024 * 1024),
    diskUsedGb: disk.usedGb,
    diskTotalGb: disk.totalGb,
    pressure,
  };
}
