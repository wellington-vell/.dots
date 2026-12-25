// This computer's CPU, GPU, temperature, memory, and root disk usage (Linux).
//
// Starting a program stalls the window, so one takes many readings and leaves each in a file, which costs
// nothing to read. It ends by itself after ROUNDS, or as soon as the app is gone.

import * as fs from "fs/promises";
import { appHome, exec } from "herdr";
import { summarizeDevTools } from "./lib/system-feed.js";

// Seconds between readings, which is also what each CPU reading averages over; the actual time is reported.
export const WINDOW = 15;
const ROUNDS = 20;
// Behind other windows, one reading at a time and less often.
const INACTIVE_MS = 45_000;
// A little over WINDOW: with no newer reading by then, nothing is taking them.
const STALE_MS = 20_000;

// herdr-perf (in its own repository) tells a program meant to stay by the script's first line.
export const PROC_SCRIPT = `# resident
import glob, json, os, subprocess, sys, time

out_path, every, rounds = sys.argv[1], float(sys.argv[2]), int(sys.argv[3])
bootstrap = 0.5
gpu_every = 30.0
app = os.getppid()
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

def gpu_nvidia():
    try:
        r = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return None
    line = r.stdout.strip().split("\\n")[0] if r.returncode == 0 else ""
    return line or None

# The same line from an AMD card's files.
def gpu_sysfs():
    def num(path):
        try:
            with open(path, "r") as f:
                return int(f.read().strip())
        except (OSError, ValueError):
            return None
    for card in sorted(glob.glob("/sys/class/drm/card*/device")):
        busy = num(f"{card}/gpu_busy_percent")
        if busy is None:
            continue
        mb = 1024 * 1024
        used, total = num(f"{card}/mem_info_vram_used") or 0, num(f"{card}/mem_info_vram_total") or 0
        temps = [t for t in map(num, sorted(glob.glob(f"{card}/hwmon/hwmon*/temp1_input"))) if t is not None]
        return f"GPU, {busy}, {used / mb}, {total / mb}, {round(temps[0] / 1000) if temps else 0}"
    return None

# Readable by the user alone: it has the command lines of what is running.
def write_out(reading):
    tmp = f"{out_path}.{self_pid}.tmp"
    try:
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(reading, f, separators=(",", ":"))
        os.replace(tmp, out_path)
    except OSError as e:
        sys.exit(f"could not save the reading: {e}")

def app_gone():
    return os.getppid() != app

prev = load_prev()
if prev is not None:
    t1, i1, ticks, win_sec = prev
else:
    t1, i1 = cpu_stat()
    ticks = proc_ticks()
    time.sleep(bootstrap)
    win_sec = bootstrap

os.makedirs(os.path.dirname(out_path), exist_ok=True)
gpu, gpu_at = None, None
for n in range(rounds):
    if n:
        time.sleep(every)
        if app_gone():
            break
    began = time.monotonic()
    if n:
        win_sec = began - last
    last = began
    t2, i2 = cpu_stat()
    dt = max(1, t2 - t1)
    di = max(0, i2 - i1)
    procs, ticks = proc_snap(ticks, dt)
    save_cur(t2, i2, ticks)
    t1, i1 = t2, i2
    # nvidia-smi is heavy: what it said holds for a while.
    if gpu_at is None or began - gpu_at >= gpu_every - 1:
        gpu, gpu_at = gpu_nvidia() or gpu_sysfs(), began
    mem_total, mem_avail = mem_info()
    disk_total, disk_used = disk_info()
    write_out({
        "at": int(time.time() * 1000),
        "dt": dt,
        "di": di,
        "windowSec": max(1, round(win_sec)),
        "memTotalKb": mem_total,
        "memAvailKb": mem_avail,
        "diskTotalKb": disk_total,
        "diskUsedKb": disk_used,
        "psi": mem_psi(),
        "cpuTempMilli": cpu_temp_milli(),
        "gpu": gpu,
        "procs": procs,
    })
if app_gone():
    try:
        os.unlink(out_path)
    except OSError:
        pass
`;

// "name, busy %, MB used, MB in all, °C", or null.
function readGpu(line) {
  const [name, busy, used, total, degrees] = String(line ?? "").split(",").map((s) => s.trim());
  const util = Number(busy || NaN), usedMb = Number(used) || 0, totalMb = Number(total) || 0, temp = Number(degrees);
  if (!Number.isFinite(util)) return null;
  return {
    gpu: Math.max(0, Math.min(100, Math.round(util))),
    gpuName: name || "GPU",
    gpuTemp: temp > 0 ? Math.round(temp) : null,
    vramUsedGb: totalMb > 0 ? usedMb / 1024 : null,
    vramTotalGb: totalMb > 0 ? totalMb / 1024 : null,
    vramPct: totalMb > 0 ? Math.max(0, Math.min(100, Math.round((usedMb / totalMb) * 100))) : null,
  };
}

// As fine as the meter shows; anything finer would make every reading look new.
const tenth = (gb) => (gb === null ? null : Math.round(gb * 10) / 10);

function summarize(parsed) {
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
  const gpuInfo = readGpu(parsed.gpu);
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

export class Sampler {
  constructor() {
    this.path = `${appHome()}/data/status-bar/system.json`;
    this.running = false;
    this.startedAt = 0;
    this.failed = false;
    this.at = 0; // of the last reading handed out
  }

  // The newest reading, once: undefined when it was handed out before, null when none can be taken.
  // Sees to it that there will be a next one; `onStart` hears when that took a program.
  async next(active, onStart = () => {}) {
    const raw = await fs.readFile(this.path, "utf8").then(JSON.parse).catch(() => null);
    const now = Date.now(), at = Number(raw?.at) || 0, age = Math.abs(now - at);
    // Another copy's program may still be at it (this mod was reloaded): the file tells.
    if (!this.running && age >= (active ? STALE_MS : INACTIVE_MS) && now - this.startedAt >= WINDOW * 1000) {
      this.start(active ? ROUNDS : 1);
      onStart();
    }
    if (age < INACTIVE_MS && at !== this.at) {
      this.at = at;
      this.failed = false;
      return summarize(raw);
    }
    return this.failed ? null : undefined;
  }

  async start(rounds) {
    this.running = true;
    this.startedAt = Date.now();
    const r = await exec("python3", ["-c", PROC_SCRIPT, this.path, String(WINDOW), String(rounds)],
      { timeout: (rounds * (WINDOW + 5) + 10) * 1000 }).catch(() => null);
    this.running = false;
    this.failed = r?.code !== 0;
  }
}
