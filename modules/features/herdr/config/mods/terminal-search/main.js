// Full-history search overlay for terminals and fullscreen agent TUIs (Ctrl+F).
// Maps the focused Herdr terminal to its live Claude Code or Antigravity JSONL transcript
// (via HC_TERMINAL_ID -> PID -> session/presence lock), falling back to full PTY scrollback
// via `hc read --lines 10000` for normal shells and remote terminals.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { focused, panes, agents, exec, hc, run, theme, settings, props, setShared, closeOverlay, checking } from "herdr";
import { buildJumpPayload } from "./lib/terminal-jump.js";

const MAX_RESULTS = 200;

// Fast Python loader: resolves exact live transcript for Claude Code / Antigravity by HC_TERMINAL_ID.
const LOAD_TRANSCRIPT_PY = String.raw`
import glob, json, os, re, sys

tid = sys.argv[1] if len(sys.argv) > 1 else ""
cwd_hint = sys.argv[2] if len(sys.argv) > 2 else ""
agent_hint = (sys.argv[3] if len(sys.argv) > 3 else "").lower()
home = os.path.expanduser("~")

def find_pids(terminal_id):
    found = []
    if not terminal_id:
        return found
    needle = f"HC_TERMINAL_ID={terminal_id}\x00".encode()
    for path in glob.glob("/proc/[0-9]*/environ"):
        try:
            raw = open(path, "rb").read()
        except Exception:
            continue
        if needle not in raw:
            continue
        pid = int(path.split("/")[2])
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\x00", b" ").decode("utf-8", "ignore").strip()
        except Exception:
            cmd = ""
        found.append((pid, cmd))
    return found

def fmt_ts(ts):
    if not ts or not isinstance(ts, str):
        return ""
    m = re.search(r"T(\d{2}:\d{2})", ts)
    return m.group(1) if m else ""

def load_claude(jsonl_path, title=""):
    entries = []
    with open(jsonl_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            kind = d.get("type")
            if kind == "ai-title" and d.get("aiTitle"):
                title = d.get("aiTitle") or title
                continue
            if kind not in ("user", "assistant"):
                continue
            msg = d.get("message") or {}
            content = msg.get("content")
            ts = fmt_ts(d.get("timestamp"))
            if isinstance(content, str):
                txt = content.strip()
                if txt and not txt.startswith("<local-command-"):
                    entries.append({"role": kind, "label": "You" if kind == "user" else "Claude", "ts": ts, "text": txt, "tool": False})
            elif isinstance(content, list):
                text_parts = []
                tool_parts = []
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    bt = b.get("type")
                    if bt == "text" and b.get("text"):
                        t = str(b["text"]).strip()
                        if t:
                            text_parts.append(t)
                    elif bt == "tool_use":
                        name = b.get("name", "tool")
                        inp = b.get("input") or {}
                        detail = ""
                        if isinstance(inp, dict):
                            for k in ("command", "file_path", "path", "pattern", "query", "description"):
                                if inp.get(k):
                                    detail = str(inp[k])[:180]
                                    break
                        tool_parts.append(f"{name}: {detail}" if detail else str(name))
                    elif bt == "tool_result":
                        rc = b.get("content")
                        if isinstance(rc, str) and rc.strip():
                            tool_parts.append(rc.strip()[:1200])
                        elif isinstance(rc, list):
                            s = "\n".join(str(x.get("text", "")) for x in rc if isinstance(x, dict) and x.get("text")).strip()
                            if s:
                                tool_parts.append(s[:1200])
                if text_parts:
                    entries.append({
                        "role": kind,
                        "label": "You" if kind == "user" else "Claude",
                        "ts": ts,
                        "text": "\n\n".join(text_parts),
                        "tool": False,
                    })
                if tool_parts:
                    entries.append({
                        "role": "tool",
                        "label": "Tool" if kind == "assistant" else "Output",
                        "ts": ts,
                        "text": "\n".join(tool_parts),
                        "tool": True,
                    })
    return {"source": "claude", "title": title or "Claude Code", "path": jsonl_path, "entries": entries}

def load_agy(jsonl_path, conv_id=""):
    entries = []
    title = ""
    with open(jsonl_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            kind = d.get("type")
            ts = fmt_ts(d.get("created_at"))
            if kind == "USER_INPUT":
                raw = str(d.get("content") or "")
                m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", raw, re.DOTALL)
                txt = (m.group(1) if m else raw).strip()
                if txt:
                    if not title:
                        title = txt.splitlines()[0][:64]
                    entries.append({"role": "user", "label": "You", "ts": ts, "text": txt, "tool": False})
            elif kind == "PLANNER_RESPONSE":
                txt = str(d.get("content") or "").strip()
                if txt:
                    entries.append({"role": "assistant", "label": "Antigravity", "ts": ts, "text": txt, "tool": False})
                calls = d.get("tool_calls") or []
                if calls:
                    parts = []
                    for c in calls:
                        if not isinstance(c, dict):
                            continue
                        name = c.get("name", "tool")
                        args = c.get("args") or c.get("arguments") or {}
                        detail = ""
                        if isinstance(args, dict):
                            for k in ("CommandLine", "Path", "Query", "query", "toolSummary"):
                                if args.get(k):
                                    detail = str(args[k])[:180]
                                    break
                        parts.append(f"{name}: {detail}" if detail else str(name))
                    if parts:
                        entries.append({"role": "tool", "label": "Tool", "ts": ts, "text": "\n".join(parts), "tool": True})
            elif kind == "GENERIC":
                txt = str(d.get("content") or "").strip()
                if txt:
                    entries.append({"role": "tool", "label": "Output", "ts": ts, "text": txt[:2000], "tool": True})
    return {"source": "antigravity", "title": title or (conv_id[:8] if conv_id else "Antigravity"), "path": jsonl_path, "entries": entries}

pids = find_pids(tid)
result = None

# 1. Exact Claude Code match via PID -> ~/.claude/sessions/<pid>.json
for pid, cmd in pids:
    sess = os.path.join(home, ".claude", "sessions", f"{pid}.json")
    if os.path.isfile(sess):
        try:
            meta = json.loads(open(sess, "r", encoding="utf-8").read())
            sid = meta.get("sessionId")
            if sid:
                matches = glob.glob(os.path.join(home, ".claude", "projects", "*", f"{sid}.jsonl"))
                if matches:
                    result = load_claude(matches[0], meta.get("name") or "")
                    break
        except Exception:
            pass

# 2. Exact Antigravity match via PID -> /proc/<pid>/fd -> presence/<uuid>.lock or conversations/<uuid>.db
if result is None:
    for pid, cmd in pids:
        if "agy" not in cmd and "antigravity" not in cmd:
            continue
        conv_id = None
        for fd in glob.glob(f"/proc/{pid}/fd/*"):
            try:
                target = os.readlink(fd)
            except Exception:
                continue
            m = re.search(r"antigravity-cli/(?:presence|conversations)/([0-9a-f-]{36})\.(?:lock|db)", target)
            if m:
                conv_id = m.group(1)
                if "/presence/" in target:
                    break
        if conv_id:
            tp = os.path.join(home, ".gemini", "antigravity-cli", "brain", conv_id, ".system_generated", "logs", "transcript.jsonl")
            if os.path.isfile(tp):
                result = load_agy(tp, conv_id)
                break

if result is None:
    print(json.dumps({"source": "none", "entries": []}))
else:
    print(json.dumps(result))
`;

function buildMatcher(query, caseSensitive, useRegex) {
  if (!query) return { regex: null, error: null };
  const flags = caseSensitive ? "g" : "gi";
  try {
    const src = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return { regex: new RegExp(src, flags), error: null };
  } catch (e) {
    return { regex: null, error: String(e?.message ?? e) };
  }
}

function findSpans(text, regex) {
  if (!regex || !text) return [];
  const spans = [];
  regex.lastIndex = 0;
  let m;
  let guard = 0;
  while ((m = regex.exec(text)) !== null && guard++ < 500) {
    const len = m[0].length;
    if (len > 0) spans.push([m.index, m.index + len]);
    if (len === 0) regex.lastIndex++;
  }
  return spans;
}

function makeSnippet(text, firstSpan, maxLen = 150) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!firstSpan) return { text: flat.slice(0, maxLen), hit: null };
  // Map original index roughly to flattened string by locating match in flat or slicing around raw span.
  const rawStart = Math.max(0, firstSpan[0] - 48);
  const rawEnd = Math.min(text.length, firstSpan[1] + 92);
  const prefix = rawStart > 0 ? "…" : "";
  const suffix = rawEnd < text.length ? "…" : "";
  const before = text.slice(rawStart, firstSpan[0]).replace(/\s+/g, " ");
  const hit = text.slice(firstSpan[0], firstSpan[1]).replace(/\s+/g, " ");
  const after = text.slice(firstSpan[1], rawEnd).replace(/\s+/g, " ");
  return {
    before: prefix + before,
    hit,
    after: after + suffix,
  };
}

function renderHighlightedLine(line, regex, t, mono) {
  const spans = findSpans(line, regex);
  if (!spans.length) {
    return div().w_full().min_w(0).whitespace_normal().text_size(12.5).line_height(1.45).text_color(t.foreground).when(Boolean(mono), (el) => el.font_family(mono)).child(line || " ");
  }
  const parts = [];
  let cursor = 0;
  for (const [s, e] of spans.slice(0, 30)) {
    if (s > cursor) parts.push(div().max_w_full().whitespace_normal().child(line.slice(cursor, s)));
    parts.push(
      div()
        .px(2)
        .rounded(3)
        .bg(t.accent + "40")
        .text_color(t.foreground)
        .font_semibold()
        .child(line.slice(s, e)),
    );
    cursor = e;
  }
  if (cursor < line.length) parts.push(div().max_w_full().whitespace_normal().child(line.slice(cursor)));
  return h_flex()
    .w_full()
    .min_w(0)
    .flex_wrap()
    .items_baseline()
    .text_size(12.5)
    .line_height(1.45)
    .text_color(t.foreground)
    .when(Boolean(mono), (el) => el.font_family(mono))
    .children(parts);
}

export default class TerminalSearch extends View {
  init(_props, cx) {
    this.loading = true;
    this.error = null;
    this.source = "none";
    this.sourceTitle = "";
    this.terminalId = null;
    this.machine = null;
    this.entries = [];
    this.includeTools = false;
    this.caseSensitive = false;
    this.useRegex = false;
    this.selected = 0;
    this.copied = false;
    this._jumping = false;
    this._lastRowClick = null;
    this.listScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();

    this.input = InputState.new({ placeholder: "Search full conversation & terminal history…" });
    this.input.on("change", (_e, cx) => {
      this.selected = 0;
      cx.notify();
    });
    this.input.on("submit", (e, cx) => {
      if (e?.modifiers?.shift) this.step(1, cx);
      else this.jumpToSelected(cx);
    });

    if (checking()) {
      this.loading = false;
      return;
    }

    // Resolve target terminal from current focus before the dialog takes focus.
    const f = focused();
    const allPanes = panes();
    const activePane = (f?.pane ? allPanes.find((p) => p.pane === f.pane) : null)
      ?? allPanes.find((p) => p.focused && p.terminal)
      ?? null;
    this.paneId = activePane?.pane ?? f?.pane ?? null;
    this.terminalId = f?.terminal || activePane?.terminal || null;
    const cwd = activePane?.cwd || f?.cwd || "";
    const agent = this.terminalId ? agents().find((a) => a.address === this.terminalId) : null;
    this.machine = this.terminalId?.includes("/") ? this.terminalId.split("/")[0] : null;
    const agentKey = agent?.program?.key || agent?.app || "";

    cx.timer.after(15, () => {
      try { this.input.focus(); } catch {}
    });

    this.loadHistory(this.terminalId, cwd, agentKey, cx);
  }

  close() {
    try { this.input?.release(); } catch {}
  }

  dismiss() {
    closeOverlay(props()?.overlay);
  }

  loadHistory(terminalId, cwd, agentKey, cx) {
    if (!terminalId) {
      this.loading = false;
      this.error = "No focused terminal found.";
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        // 1. Try exact local agent transcript (Claude Code / Antigravity)
        if (!this.machine) {
          const py = await exec("python3", ["-c", LOAD_TRANSCRIPT_PY, terminalId, cwd, agentKey], {
            cwd: cwd || "/tmp",
            timeout: 8_000,
          }).catch(() => null);
          if (py?.code === 0 && py.stdout?.trim()) {
            const parsed = JSON.parse(py.stdout);
            if (parsed.source !== "none" && Array.isArray(parsed.entries) && parsed.entries.length > 0) {
              this.source = parsed.source;
              this.sourceTitle = parsed.title || parsed.source;
              this.entries = parsed.entries.map((e, idx) => ({ ...e, idx: idx + 1 }));
              this.loading = false;
              cx.notify();
              return;
            }
          }
        }

        // 2. Fallback: full PTY scrollback via `hc read <terminal> --lines 10000`
        const r = await hc(["read", terminalId, "--lines", "10000", "--json"]).catch(() => null);
        if (r?.code === 0) {
          const rawText = JSON.parse(r.stdout || "{}").text ?? "";
          const lines = rawText.split("\n");
          // Trim trailing empty lines while keeping authentic line numbers.
          while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
          this.source = "scrollback";
          this.sourceTitle = `${terminalId} · ${lines.length} lines`;
          this.entries = lines
            .map((line, i) => ({
              idx: i + 1,
              role: "line",
              label: `L${i + 1}`,
              ts: "",
              text: line,
              tool: false,
            }))
            .filter((e) => e.text.trim().length > 0);
        } else {
          this.error = "Could not read terminal history.";
        }
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 140);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  computeMatches() {
    const q = this.input.value().trim();
    const { regex, error } = buildMatcher(q, this.caseSensitive, this.useRegex);
    const pool = this.source === "scrollback" || this.includeTools
      ? this.entries
      : this.entries.filter((e) => !e.tool);

    if (!q) {
      // Show newest messages first when query is empty so recent history is immediately browsable.
      const recent = pool.slice(-MAX_RESULTS).reverse().map((entry) => ({
        entry,
        spans: [],
        count: 0,
      }));
      return { matches: recent, totalEntries: pool.length, totalHits: 0, regex: null, error: null };
    }
    if (error || !regex) {
      return { matches: [], totalEntries: pool.length, totalHits: 0, regex: null, error };
    }

    const matches = [];
    let totalHits = 0;
    for (let i = pool.length - 1; i >= 0; i--) {
      const entry = pool[i];
      const spans = findSpans(entry.text, regex);
      if (!spans.length) continue;
      totalHits += spans.length;
      if (matches.length < MAX_RESULTS) matches.push({ entry, spans, count: spans.length });
    }
    return { matches, totalEntries: pool.length, totalHits, regex, error: null };
  }

  step(delta, cx) {
    const { matches } = this.computeMatches();
    if (!matches.length) return;
    this.selected = (this.selected + delta + matches.length) % matches.length;
    this.listScroll.scroll_to_item(this.selected);
    cx.notify();
  }

  jumpToSelected() {
    if (this._jumping || this.loading) return;
    const { matches } = this.computeMatches();
    if (!matches.length) return;
    const idx = Math.max(0, Math.min(matches.length - 1, this.selected));
    const current = matches[idx];
    if (!current || !this.terminalId) return;
    this._jumping = true;
    const payload = buildJumpPayload({
      terminalId: this.terminalId,
      paneId: this.paneId,
      source: this.source,
      entries: this.entries,
      current,
      query: this.input.value().trim(),
    });
    setShared("terminal-search.jump", payload);
    this.dismiss();
    run("status-bar.scroll-jump");
  }

  render(cx) {
    const t = theme();
    const mono = settings().font_family ?? "JetBrains Mono";
    const { matches, totalEntries, totalHits, regex, error: regexError } = this.computeMatches();
    if (this.selected >= matches.length) this.selected = Math.max(0, matches.length - 1);
    const current = matches[this.selected] ?? null;
    const query = this.input.value().trim();
    const isAgentSource = this.source === "claude" || this.source === "antigravity";

    const roleColor = (role) => {
      if (role === "user") return t.accent;
      if (role === "assistant") return t.done;
      if (role === "tool") return t.working;
      return t.muted;
    };

    const toggleChip = (id, label, active, tip, onClick) => div()
      .id(id)
      .flex_none()
      .h(22)
      .px(7)
      .rounded(5)
      .flex()
      .items_center()
      .cursor_pointer()
      .text_size(11)
      .font_medium()
      .border_1()
      .border_color(active ? t.accent : t.border)
      .bg(active ? t.selected : t.background)
      .text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx2) => {
        onClick();
        this.selected = 0;
        cx2.notify();
      })
      .child(label);

    const sourceBadgeText = this.loading
      ? "Loading history…"
      : this.source === "claude"
        ? `Claude Code · ${this.sourceTitle}`
        : this.source === "antigravity"
          ? `Antigravity · ${this.sourceTitle}`
          : this.source === "scrollback"
            ? `Scrollback · ${this.sourceTitle}`
            : "History";

    const previewLines = current
      ? current.entry.text.split("\n").slice(0, 120)
      : [];

    return v_flex()
      .id("terminal-search")
      .size_full()
      .bg(t.popover ?? t.chrome)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((ev, cx2) => {
        const k = (ev.key ?? "").toLowerCase();
        const alt = Boolean(ev.modifiers?.alt);
        const shift = Boolean(ev.modifiers?.shift);
        if (k === "escape") {
          cx2.stop_propagation();
          this.dismiss();
          return;
        }
        if (k === "down") {
          cx2.stop_propagation();
          this.step(1, cx2);
          return;
        }
        if (k === "up") {
          cx2.stop_propagation();
          this.step(-1, cx2);
          return;
        }
        if (k === "enter" && !shift) {
          cx2.stop_propagation();
          this.jumpToSelected();
          return;
        }
        if (k === "enter" && shift) {
          cx2.stop_propagation();
          this.step(1, cx2);
          return;
        }
        if (alt && k === "t" && isAgentSource) {
          cx2.stop_propagation();
          this.includeTools = !this.includeTools;
          this.selected = 0;
          cx2.notify();
          return;
        }
        if (alt && k === "c") {
          cx2.stop_propagation();
          this.caseSensitive = !this.caseSensitive;
          this.selected = 0;
          cx2.notify();
          return;
        }
        if (alt && k === "r") {
          cx2.stop_propagation();
          this.useRegex = !this.useRegex;
          this.selected = 0;
          cx2.notify();
          return;
        }
      })
      // Search header bar
      .child(
        v_flex()
          .flex_none()
          .px(12)
          .pt(10)
          .pb(8)
          .gap(7)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .w_full()
              .gap(8)
              .items_center()
              .child(svg("mods/workspace-chrome/search.svg").size(14).flex_none().text_color(t.muted))
              .child(div().flex_1().min_w(0).child(Input.new(this.input)))
              .when(Boolean(query) && !regexError, (el) => el.child(
                div()
                  .flex_none()
                  .text_size(11.5)
                  .text_color(matches.length ? t.muted : t.blocked)
                  .child(matches.length ? `${this.selected + 1}/${matches.length} (${totalHits} hits)` : "No matches"),
              ))
              .child(
                div()
                  .id("ts-screen-find")
                  .flex_none()
                  .h(24)
                  .px(8)
                  .rounded(5)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_size(11)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Use Herdr native on-screen highlight search (Ctrl+Alt+F)")
                  .on_click(() => {
                    this.dismiss();
                    run("terminal.search");
                  })
                  .child("On-screen"),
              ),
          )
          .child(
            h_flex()
              .w_full()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(`${sourceBadgeText}${!this.loading ? ` · ${totalEntries} entries` : ""}`),
              )
              .when(isAgentSource, (el) => el.child(
                toggleChip("ts-tools", "Tools & output", this.includeTools, "Include tool calls & command output (Alt+T)", () => {
                  this.includeTools = !this.includeTools;
                }),
              ))
              .child(toggleChip("ts-case", "Aa", this.caseSensitive, "Match case (Alt+C)", () => {
                this.caseSensitive = !this.caseSensitive;
              }))
              .child(toggleChip("ts-regex", ".*", this.useRegex, "Regular expression (Alt+R)", () => {
                this.useRegex = !this.useRegex;
              })),
          )
          .when(Boolean(regexError || this.error), (el) => el.child(
            div().text_size(11.5).text_color(t.blocked).child(regexError || this.error),
          )),
      )
      // Match list (top half)
      .child(
        v_flex()
          .id("ts-results")
          .flex_1()
          .min_h(0)
          .p(6)
          .gap(2)
          .overflow_y_scrollbar()
          .track_scroll(this.listScroll)
          .when(this.loading, (el) => el.child(
            div().p(20).text_center().text_size(12.5).text_color(t.muted).child("Loading full history…"),
          ))
          .when(!this.loading && matches.length === 0, (el) => el.child(
            div().p(24).text_center().text_size(12.5).text_color(t.dim).child(
              query ? `No matches for "${query}"` : "No history entries found.",
            ),
          ))
          .children(matches.map((m, idx) => {
            const on = idx === this.selected;
            const e = m.entry;
            const rc = roleColor(e.role);
            const snip = makeSnippet(e.text, m.spans[0]);
            return h_flex()
              .id(`ts-row-${e.idx}-${idx}`)
              .w_full()
              .min_h(30)
              .px(8)
              .py(5)
              .gap(8)
              .flex_none()
              .rounded(6)
              .items_center()
              .cursor_pointer()
              .when(on, (el) => el.bg(t.selected))
              .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
              .on_click((_ev, cx2) => {
                const now = Date.now();
                const isDbl = this._lastRowClick && this._lastRowClick.idx === idx && now - this._lastRowClick.at < 400;
                this._lastRowClick = { idx, at: now };
                this.selected = idx;
                if (isDbl) {
                  this.jumpToSelected();
                  return;
                }
                cx2.notify();
              })
              .child(
                div()
                  .flex_none()
                  .w(66)
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(rc + "22")
                  .text_size(10)
                  .font_semibold()
                  .text_color(rc)
                  .text_center()
                  .truncate()
                  .child(e.label),
              )
              .child(
                snip.hit
                  ? h_flex()
                      .flex_1()
                      .min_w(0)
                      .overflow_hidden()
                      .items_center()
                      .text_size(12)
                      .when(this.source === "scrollback", (el) => el.font_family(mono).text_size(11.5))
                      .child(div().text_color(t.muted).truncate().child(snip.before))
                      .child(
                        div()
                          .flex_none()
                          .px(2)
                          .rounded(3)
                          .bg(t.accent + "40")
                          .text_color(t.foreground)
                          .font_semibold()
                          .child(snip.hit),
                      )
                      .child(div().flex_1().min_w(0).text_color(t.foreground).truncate().child(snip.after))
                  : div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(12)
                      .when(this.source === "scrollback", (el) => el.font_family(mono).text_size(11.5))
                      .text_color(on ? t.foreground : t.muted)
                      .child(snip.text),
              )
              .when(m.count > 1, (el) => el.child(
                div().flex_none().px(5).py(0.5).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(`${m.count}×`),
              ))
              .when(Boolean(e.ts), (el) => el.child(
                div().flex_none().text_size(10.5).text_color(t.dim).child(e.ts),
              ));
          })),
      )
      // Full message preview pane (bottom half)
      .when(Boolean(current), (el) => el.child(
        v_flex()
          .flex_none()
          .h(220)
          .border_t(1)
          .border_color(t.border)
          .bg(t.background)
          .child(
            h_flex()
              .flex_none()
              .h(30)
              .px(12)
              .gap(8)
              .items_center()
              .border_b(1)
              .border_color(t.border)
              .bg(t.chrome)
              .child(
                div()
                  .text_size(11)
                  .font_semibold()
                  .text_color(roleColor(current.entry.role))
                  .child(`${current.entry.label}${current.entry.ts ? ` · ${current.entry.ts}` : ""}`),
              )
              .when(current.count > 0, (x) => x.child(
                div().text_size(11).text_color(t.dim).child(`${current.count} match${current.count === 1 ? "" : "es"}`),
              ))
              .child(div().flex_1())
              .child(
                div()
                  .id("ts-jump")
                  .flex_none()
                  .h(21)
                  .px(8)
                  .rounded(4)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(t.accent + "28")
                  .border_1()
                  .border_color(t.accent + "66")
                  .text_size(11)
                  .font_semibold()
                  .text_color(t.accent)
                  .hover((s) => s.bg(t.accent + "40"))
                  .tooltip("Jump and smooth-scroll chat to this message (Enter)")
                  .on_click(() => this.jumpToSelected())
                  .child("Jump ↵"),
              )
              .child(
                div()
                  .id("ts-copy")
                  .flex_none()
                  .h(21)
                  .px(8)
                  .rounded(4)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.border)
                  .text_size(11)
                  .text_color(this.copied ? t.done : t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx2) => {
                    cx2.write_to_clipboard(current.entry.text);
                    this.copied = true;
                    cx2.notify();
                    cx2.timer.after(1500, (cx3) => {
                      this.copied = false;
                      cx3.notify();
                    });
                  })
                  .child(this.copied ? "Copied!" : "Copy text"),
              ),
          )
          .child(
            v_flex()
              .id("ts-preview")
              .flex_1()
              .min_h(0)
              .px(12)
              .py(8)
              .gap(2)
              .overflow_y_scrollbar()
              .track_scroll(this.previewScroll)
              .children(previewLines.map((line) =>
                renderHighlightedLine(line, regex, t, this.source === "scrollback" || current.entry.tool ? mono : null),
              )),
          ),
      ))
      // Footer hint bar
      .child(
        h_flex()
          .flex_none()
          .h(26)
          .px(12)
          .gap(12)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child("Enter: jump to chat")
          .child("↑/↓: navigate")
          .child("Alt+C: case")
          .child("Alt+R: regex")
          .when(isAgentSource, (el) => el.child("Alt+T: tools"))
          .child(div().flex_1())
          .child("Esc: close"),
      );
  }
}
