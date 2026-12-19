// This computer's CPU and memory (Linux), from /proc: nothing kept running.

import { exec } from "herdr";

// Seconds each CPU reading averages over; the status bar samples a little less often than this.
export const WINDOW = 4;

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
printf '%s %s %s %s %s\\n' "$dt" "$di" "$mem_total" "$mem_avail" "$psi"
`;

export async function sample() {
  const r = await exec("sh", ["-c", SCRIPT, "sh", String(WINDOW)], { timeout: (WINDOW + 5) * 1000 });
  if (r.code !== 0) throw new Error("proc sampling failed");
  const [dt, di, memTotalKb, memAvailKb, psiRaw] = r.stdout.trim().split(/\s+/);
  const dTotal = Number(dt), dIdle = Number(di), totalKb = Number(memTotalKb), availKb = Number(memAvailKb);
  if (!dTotal || !totalKb) throw new Error("proc gave no reading");
  const cpu = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
  const usedKb = Math.max(0, totalKb - availKb);
  const ram = Math.max(0, Math.min(100, Math.round((usedKb / totalKb) * 100)));
  const psi = Number(psiRaw) || 0;
  // Map PSI some avg10 / usage onto 1 (normal), 2 (high), 4 (critical) to match the status bar thresholds.
  const pressure = psi >= 25 || ram >= 90 ? 4 : psi >= 5 || ram >= 75 ? 2 : 1;
  return { cpu, ram, usedGb: usedKb / (1024 * 1024), totalGb: totalKb / (1024 * 1024), pressure };
}
