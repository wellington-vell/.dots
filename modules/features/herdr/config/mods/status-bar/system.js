// This computer's CPU, GPU, temperature, memory, and root disk usage (Linux): nothing kept running.

import { exec } from "herdr";
import { summarizeDevTools } from "./lib/system-feed.js";

// Default interval (seconds) each CPU reading averages over; actual delta between samples is reported dynamically.
export const WINDOW = 15;
// Cache GPU telemetry (nvidia-smi is heavy) and probe misses so we don't shell out on every sample.
const GPU_EVERY = 30_000;
const GPU_RETRY_MISS = 60_000;
let gpuCache = { at: 0, value: null };
let gpuMissAt = 0;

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

const gpuDue = (now) => !(gpuCache.value && now - gpuCache.at < GPU_EVERY) && !(gpuMissAt && now - gpuMissAt < GPU_RETRY_MISS);

// `nv` is what nvidia-smi said, or empty.
async function readGpu(nv) {
  if (nv) {
    const line = nv.split("\n")[0];
    const parts = line.split(",").map((s) => s.trim());
    const util = Number(parts[1]);
    if (Number.isFinite(util)) {
      const usedMb = Number(parts[2]) || 0;
      const totalMb = Number(parts[3]) || 0;
      const temp = Number(parts[4]);
      gpuMissAt = 0;
      const val = {
        gpu: Math.max(0, Math.min(100, Math.round(util))),
        gpuName: parts[0] || "GPU",
        gpuTemp: Number.isFinite(temp) && temp > 0 ? Math.round(temp) : null,
        vramUsedGb: totalMb > 0 ? usedMb / 1024 : null,
        vramTotalGb: totalMb > 0 ? totalMb / 1024 : null,
        vramPct: totalMb > 0 ? Math.max(0, Math.min(100, Math.round((usedMb / totalMb) * 100))) : null,
      };
      gpuCache = { at: Date.now(), value: val };
      return val;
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
      const val = {
        gpu: Math.max(0, Math.min(100, Math.round(util))),
        gpuName: "GPU",
        gpuTemp: gTempMilli > 0 ? Math.round(gTempMilli / 1000) : null,
        vramUsedGb: vTot > 0 ? vUsed / (1024 ** 3) : null,
        vramTotalGb: vTot > 0 ? vTot / (1024 ** 3) : null,
        vramPct: vTot > 0 ? Math.max(0, Math.min(100, Math.round((vUsed / vTot) * 100))) : null,
      };
      gpuCache = { at: Date.now(), value: val };
      return val;
    }
  }
  gpuMissAt = Date.now();
  gpuCache = { at: 0, value: null };
  return null;
}

const PROC_SCRIPT = `
import glob, json, os, sys, time

bootstrap = float(sys.argv[1])
self_pid = os.getpid()
page_kb = os.sysconf("SC_PAGE_SIZE") / 1024.0
run_dir = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
state_path = os.path.join(run_dir, f"herdr-proc-snap-{os.getuid()}.json")

def cpu_stat():
    with open("/proc/stat", "r") as f:
        parts = [int(x) for x in f.readline().split()[1:9]]
    return sum(parts), parts[3] + parts[4]

def proc_ticks():
    out = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        if pid == self_pid:
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as f:
                s = f.read()
            rp = s.rfind(b")")
            if rp < 0:
                continue
            fields = s[rp + 2:].split()
            out[pid] = int(fields[11]) + int(fields[12])
        except OSError:
            pass
    return out

def proc_snap(prev_ticks, d_total):
    procs = []
    cur_ticks = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        if pid == self_pid:
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as f:
                s = f.read()
            lp = s.find(b"(")
            rp = s.rfind(b")")
            if lp < 0 or rp < 0:
                continue
            comm = s[lp + 1:rp].decode("utf-8", "replace")
            fields = s[rp + 2:].split()
            ticks = int(fields[11]) + int(fields[12])
            cur_ticks[pid] = ticks
            rss_mb = (int(fields[21]) * page_kb) / 1024.0
            dt = max(0, ticks - prev_ticks.get(pid, 0))
            cpu = (dt / d_total) * 100.0 if d_total > 0 else 0.0
            if cpu < 0.3 and rss_mb < 12.0:
                continue
            args = ""
            try:
                with open(f"/proc/{name}/cmdline", "rb") as cf:
                    raw = cf.read(1024)
                args = raw.replace(b"\\x00", b" ").decode("utf-8", "replace").strip()[:640]
            except OSError:
                pass
            swap_mb = 0.0
            if rss_mb >= 12.0:
                try:
                    with open(f"/proc/{name}/status", "r") as sf:
                        for sline in sf:
                            if sline.startswith("VmSwap:"):
                                swap_mb = int(sline.split()[1]) / 1024.0
                                break
                except OSError:
                    pass
            procs.append({"comm": comm, "args": args, "cpu": round(cpu, 2), "ramMb": round(rss_mb, 1), "swapMb": round(swap_mb, 1)})
        except OSError:
            pass
    return procs, cur_ticks

def mem_info():
    total = avail = 0
    with open("/proc/meminfo", "r") as f:
        for line in f:
            if line.startswith("MemTotal:"):
                total = int(line.split()[1])
            elif line.startswith("MemAvailable:"):
                avail = int(line.split()[1])
    return total, avail

def mem_psi():
    try:
        with open("/proc/pressure/memory", "r") as f:
            for line in f:
                if line.startswith("some "):
                    for tok in line.split():
                        if tok.startswith("avg10="):
                            return float(tok.split("=", 1)[1])
    except OSError:
        pass
    return 0.0

def disk_info():
    try:
        st = os.statvfs("/")
        total_kb = (st.f_blocks * st.f_frsize) // 1024
        used_kb = ((st.f_blocks - st.f_bfree) * st.f_frsize) // 1024
        return total_kb, max(0, used_kb)
    except OSError:
        return 0, 0

def cpu_temp_milli():
    for h in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        try:
            with open(f"{h}/name", "r") as f:
                nm = f.read().strip()
        except OSError:
            continue
        if nm in ("k10temp", "zenpower"):
            try:
                return int(open(f"{h}/temp1_input").read().strip())
            except OSError:
                pass
        elif nm == "coretemp":
            for inp in sorted(glob.glob(f"{h}/temp*_input")):
                lbl_path = inp.replace("_input", "_label")
                try:
                    if open(lbl_path).read().strip() == "Package id 0":
                        return int(open(inp).read().strip())
                except OSError:
                    pass
            try:
                return int(open(f"{h}/temp1_input").read().strip())
            except OSError:
                pass
    for z in sorted(glob.glob("/sys/class/thermal/thermal_zone*")):
        try:
            if open(f"{z}/type").read().strip() == "x86_pkg_temp":
                return int(open(f"{z}/temp").read().strip())
        except OSError:
            pass
    return 0

def load_prev():
    try:
        with open(state_path, "r") as f:
            data = json.load(f)
        age = time.monotonic() - float(data.get("mono", 0))
        if 0.5 <= age <= 120.0:
            return int(data["t"]), int(data["i"]), {int(k): int(v) for k, v in (data.get("p") or {}).items()}, age
    except Exception:
        pass
    return None

def save_cur(t, i, ticks):
    try:
        tmp = f"{state_path}.{self_pid}.tmp"
        with open(tmp, "w") as f:
            json.dump({"t": t, "i": i, "mono": time.monotonic(), "p": ticks}, f, separators=(",", ":"))
        os.replace(tmp, state_path)
    except OSError:
        pass

# From here rather than from the app: it is large, so each program it starts costs it far more.
gpu = None
if "gpu" in sys.argv[2:]:
    import subprocess
    try:
        gpu = subprocess.Popen(
            ["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    except OSError:
        pass

def gpu_reading():
    if gpu is None:
        return ""
    try:
        out = gpu.communicate(timeout=3)[0]
        return out.strip() if gpu.returncode == 0 else ""
    except subprocess.TimeoutExpired:
        gpu.kill()
        return ""

prev = load_prev()
if prev is not None:
    t1, i1, p1, win_sec = prev
else:
    t1, i1 = cpu_stat()
    p1 = proc_ticks()
    time.sleep(bootstrap)
    win_sec = bootstrap

t2, i2 = cpu_stat()
dt = max(1, t2 - t1)
di = max(0, i2 - i1)
gpu_text = gpu_reading()
mem_total, mem_avail = mem_info()
disk_total, disk_used = disk_info()
procs, cur_ticks = proc_snap(p1, dt)
save_cur(t2, i2, cur_ticks)
print(json.dumps({
    "dt": dt,
    "di": di,
    "windowSec": max(1, round(win_sec)),
    "memTotalKb": mem_total,
    "memAvailKb": mem_avail,
    "diskTotalKb": disk_total,
    "diskUsedKb": disk_used,
    "psi": mem_psi(),
    "cpuTempMilli": cpu_temp_milli(),
    "gpu": gpu_text,
    "procs": procs,
}))
`;

// As fine as the meter shows; anything finer would make every reading look new.
const tenth = (gb) => (gb === null ? null : Math.round(gb * 10) / 10);

export async function sample() {
  const askGpu = gpuDue(Date.now());
  const r = await exec("python3", ["-c", PROC_SCRIPT, "0.5", ...(askGpu ? ["gpu"] : [])], { timeout: 6_000 });
  if (r.code !== 0) throw new Error("proc sampling failed");
  const parsed = JSON.parse(r.stdout || "{}");
  const dTotal = Number(parsed.dt), dIdle = Number(parsed.di);
  const totalKb = Number(parsed.memTotalKb), availKb = Number(parsed.memAvailKb);
  if (!dTotal || !totalKb) throw new Error("proc gave no reading");
  const cpuExact = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10));
  const cpu = Math.round(cpuExact);
  const cpuTempMilli = Number(parsed.cpuTempMilli) || 0;
  const cpuTemp = cpuTempMilli > 0 ? Math.round(cpuTempMilli / 100) / 10 : null;
  const usedKb = Math.max(0, totalKb - availKb);
  const ram = Math.max(0, Math.min(100, Math.round((usedKb / totalKb) * 100)));
  const psi = Number(parsed.psi) || 0;
  // Map PSI some avg10 / usage onto 1 (normal), 2 (high), 4 (critical) to match the status bar thresholds.
  const pressure = psi >= 25 || ram >= 90 ? 4 : psi >= 5 || ram >= 75 ? 2 : 1;
  const totalGbRaw = totalKb / (1024 * 1024);
  const devTools = summarizeDevTools(parsed.procs, totalGbRaw, cpuExact);
  const diskTotalKb = Number(parsed.diskTotalKb) || 0;
  const diskUsedKb = Number(parsed.diskUsedKb) || 0;
  const disk = diskTotalKb > 0 ? Math.max(0, Math.min(100, Math.round((diskUsedKb / diskTotalKb) * 100))) : null;
  const diskUsedGb = diskTotalKb > 0 ? diskUsedKb / (1024 * 1024) : null;
  const diskTotalGb = diskTotalKb > 0 ? diskTotalKb / (1024 * 1024) : null;
  const gpuInfo = askGpu ? await readGpu(parsed.gpu) : gpuCache.value;
  return {
    cpu,
    cpuExact,
    cpuTemp,
    gpu: gpuInfo?.gpu ?? null,
    gpuName: gpuInfo?.gpuName ?? null,
    gpuTemp: gpuInfo?.gpuTemp ?? null,
    vramUsedGb: tenth(gpuInfo?.vramUsedGb ?? null),
    vramTotalGb: tenth(gpuInfo?.vramTotalGb ?? null),
    vramPct: gpuInfo?.vramPct ?? null,
    ram,
    disk,
    usedGb: tenth(usedKb / (1024 * 1024)),
    totalGb: tenth(totalGbRaw),
    diskUsedGb: tenth(diskUsedGb),
    diskTotalGb: tenth(diskTotalGb),
    pressure,
    window: Number(parsed.windowSec) || WINDOW,
    devTools,
  };
}
