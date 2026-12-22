// Smooth scroll-to-match engine for Herdr terminals (both scrollback and alt-screen TUIs).
// Shared between terminal-search (builds jump payload) and status-bar (runs animation after overlay closes).

import { focused, panes, run, terminalRows } from "herdr";

export function cleanForMatch(str) {
  return String(str || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~#>]+/g, " ")
    .replace(/[│┃─━╭╮╰╯┌┐└┘├┤┬┴┼═║•●○▸▾▶◀❯]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function extractNeedles(text, matchSpan = null, maxNeedles = 6) {
  const raw = String(text || "");
  if (!raw.trim()) return [];
  const out = [];
  const push = (s) => {
    const c = cleanForMatch(s);
    if (!c) return;
    if (c.length < 5 && raw.trim().length >= 8) return;
    if (!out.includes(c)) out.push(c);
  };

  if (Array.isArray(matchSpan) && matchSpan.length === 2 && matchSpan[1] > matchSpan[0]) {
    const [s, e] = matchSpan;
    const around = cleanForMatch(raw.slice(Math.max(0, s - 22), Math.min(raw.length, e + 42)));
    if (around.length >= 10) push(around.slice(0, 44));
    if (around.length >= 26) push(around.slice(0, 26));
    const after = cleanForMatch(raw.slice(s, Math.min(raw.length, e + 36)));
    if (after.length >= 8) push(after.slice(0, 32));
    if (after.length >= 18) push(after.slice(0, 18));
    if (out.length) {
      out.sort((a, b) => b.length - a.length);
      return out.slice(0, maxNeedles);
    }
  }

  const lines = raw
    .split("\n")
    .map((l) => cleanForMatch(l))
    .filter((l) => l.length >= 4);

  for (const line of lines.slice(0, 3)) {
    if (line.length > 44) {
      push(line.slice(0, 44));
      push(line.slice(Math.floor(line.length * 0.25), Math.floor(line.length * 0.25) + 34));
    } else {
      push(line);
    }
    if (line.length > 24) push(line.slice(0, 24));
  }

  if (!out.length) push(raw.slice(0, 44));
  out.sort((a, b) => b.length - a.length);
  return out.slice(0, maxNeedles);
}

export function buildJumpPayload({ terminalId, paneId, source, entries, current, query }) {
  const entry = current.entry;
  const matchSpan = current.spans?.[0] ?? null;
  const targetNeedles = extractNeedles(entry.text, matchSpan, 6);

  // Fallback anchor needles: start of this entry (if searching mid-message) or nearest preceding
  // non-tool message (if the selected entry is a collapsed tool call/output).
  let anchorNeedles = [];
  if (entry.tool) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].idx < entry.idx && !entries[i].tool) {
        anchorNeedles = extractNeedles(entries[i].text, null, 3);
        break;
      }
    }
  } else if (matchSpan) {
    anchorNeedles = extractNeedles(entry.text, null, 3);
  }

  // Chronological landmarks for non-tool messages (fast direction + distance detection in alt-screen).
  const landmarks = [];
  for (const e of entries) {
    if (e.tool) continue;
    const needles = extractNeedles(e.text, null, 2);
    if (needles.length) landmarks.push({ idx: e.idx, role: e.role, needles });
  }

  return {
    id: Date.now(),
    terminalId,
    paneId: paneId ?? null,
    source,
    query: query || "",
    totalEntries: entries.length,
    target: {
      idx: entry.idx,
      role: entry.role,
      tool: Boolean(entry.tool),
      lineNo: source === "scrollback" ? entry.idx : null,
    },
    targetNeedles,
    anchorNeedles,
    landmarks,
  };
}

function rowToText(row) {
  if (!row?.cells?.length) return "";
  let out = "";
  for (let i = 0; i < row.cells.length; i++) {
    const t = row.cells[i].text;
    out += t ? t : " ";
  }
  return out.trimEnd();
}

function findNeedlesInRows(rawRows, needles, detectSticky = false) {
  if (!rawRows?.length || !needles?.length) return null;
  const cleaned = rawRows.map(cleanForMatch);

  const searchRange = (start, end) => {
    // 1. Single-row exact match (longest needles first)
    for (const needle of needles) {
      for (let r = start; r < end; r++) {
        if (cleaned[r].includes(needle)) return r;
      }
    }
    // 2. Multi-row match across soft/hard terminal line wraps (2-3 consecutive rows)
    for (const needle of needles) {
      for (let r = start; r < end - 1; r++) {
        const joined = `${cleaned[r]} ${cleaned[r + 1]}${r + 2 < end ? " " + cleaned[r + 2] : ""}`;
        if (joined.includes(needle)) return r;
      }
    }
    return -1;
  };

  if (detectSticky && rawRows.length > 4) {
    const bodyRow = searchRange(2, rawRows.length);
    if (bodyRow >= 0) return { row: bodyRow, inStickyHeader: false };
    const stickyRow = searchRange(0, 2);
    if (stickyRow >= 0) return { row: stickyRow, inStickyHeader: true };
    return null;
  }

  const row = searchRange(0, rawRows.length);
  return row >= 0 ? { row, inStickyHeader: false } : null;
}

function findAllMatchesInHistory(terminalId, total, needles, maxScanRows = 12000) {
  if (!total || !needles?.length) return [];
  const startFrom = Math.max(0, total - maxScanRows);
  const allRows = [];
  for (let from = startFrom; from < total; from += 128) {
    const count = Math.min(128, total - from);
    const chunk = terminalRows(terminalId, from, count);
    if (!chunk?.rows?.length) break;
    for (const row of chunk.rows) allRows.push(cleanForMatch(rowToText(row)));
  }

  const hits = [];
  for (const needle of needles) {
    for (let i = 0; i < allRows.length; i++) {
      if (allRows[i].includes(needle)) {
        hits.push(startFrom + i);
      } else if (i + 1 < allRows.length && `${allRows[i]} ${allRows[i + 1]}`.includes(needle)) {
        hits.push(startFrom + i);
      }
    }
    if (hits.length) break;
  }
  return hits;
}

function sleep(cx, ms) {
  return new Promise((resolve) => cx.timer.after(ms, resolve));
}

function findBodyEnd(rawRows) {
  const H = rawRows.length;
  let bottomDivider = -1;
  for (let r = H - 1; r >= Math.max(6, H - 12); r--) {
    if (/^[─━═]{20,}/.test(rawRows[r].trim())) {
      bottomDivider = r;
      break;
    }
  }
  if (bottomDivider > 6) {
    for (let r = bottomDivider - 1; r >= Math.max(6, bottomDivider - 6); r--) {
      if (/^[─━═]{20,}/.test(rawRows[r].trim())) return r;
    }
    return bottomDivider;
  }
  return Math.max(6, H - 5);
}

function inspectAltScreen(terminalId, needles, landmarks) {
  const snap = terminalRows(terminalId, 0, 128);
  if (!snap?.rows?.length) return null;
  const rawRows = snap.rows.map(rowToText);
  const H = rawRows.length;
  const bodyEnd = findBodyEnd(rawRows);
  const bodyRows = rawRows.slice(0, bodyEnd);
  const fingerprint = bodyRows.join("\n");
  const hit = findNeedlesInRows(bodyRows, needles, true);

  let minVisibleIdx = Infinity;
  let maxVisibleIdx = -Infinity;
  const scanRows = bodyRows.length > 4 ? bodyRows.slice(2) : bodyRows;
  for (const lm of landmarks) {
    if (!lm.needles?.length) continue;
    if (findNeedlesInRows(scanRows, lm.needles, false)) {
      if (lm.idx < minVisibleIdx) minVisibleIdx = lm.idx;
      if (lm.idx > maxVisibleIdx) maxVisibleIdx = lm.idx;
    }
  }

  return { H, bodyEnd, fingerprint, hit, minVisibleIdx, maxVisibleIdx };
}

async function smoothScrollNormal(job, pane, cx, isAlive) {
  const { terminalId, target, targetNeedles, anchorNeedles, totalEntries } = job;
  const scroll = pane.scroll;
  if (!scroll || scroll.total <= scroll.len) return;

  let matchRow = -1;

  // For scrollback mode, check near the exact line number first.
  if (job.source === "scrollback" && target.lineNo) {
    const approx = Math.max(0, Math.min(scroll.total - 1, target.lineNo - 1));
    const from = Math.max(0, approx - 32);
    const snap = terminalRows(terminalId, from, Math.min(128, scroll.total - from));
    if (snap?.rows?.length) {
      const hit = findNeedlesInRows(snap.rows.map(rowToText), targetNeedles, false);
      if (hit) matchRow = from + hit.row;
    }
  }

  if (matchRow < 0) {
    let hits = findAllMatchesInHistory(terminalId, scroll.total, targetNeedles);
    if (!hits.length && anchorNeedles?.length) {
      hits = findAllMatchesInHistory(terminalId, scroll.total, anchorNeedles);
    }
    if (!hits.length) return;
    if (hits.length === 1) {
      matchRow = hits[0];
    } else {
      // Pick the occurrence closest to the entry's relative chronological position.
      const ratio = totalEntries > 1 ? (target.idx - 1) / (totalEntries - 1) : 1;
      const expectedRow = ratio * scroll.total;
      matchRow = hits.reduce((best, r) =>
        Math.abs(r - expectedRow) < Math.abs(best - expectedRow) ? r : best,
      );
    }
  }

  const maxOffset = Math.max(0, scroll.total - scroll.len);
  const desiredTop = Math.floor(scroll.len * 0.28);
  const targetOffset = Math.max(0, Math.min(maxOffset, matchRow - desiredTop));
  const startOffset = scroll.offset;
  const totalDelta = targetOffset - startOffset;
  if (totalDelta === 0) return;

  const durationMs = Math.max(220, Math.min(480, Math.round(180 + Math.sqrt(Math.abs(totalDelta)) * 18)));
  const t0 = Date.now();
  let current = startOffset;

  while (isAlive()) {
    const elapsed = Date.now() - t0;
    const t = Math.min(1, elapsed / durationMs);
    // Cubic ease-out: quick start, soft deceleration onto target.
    const eased = 1 - Math.pow(1 - t, 3);
    const next = Math.round(startOffset + totalDelta * eased);
    const step = next - current;
    if (step !== 0) {
      run("terminal.scroll", { lines: step, terminal: terminalId });
      current += step;
    }
    if (t >= 1) break;
    await sleep(cx, 16);
  }
}

async function smoothScrollAltScreen(job, cx, isAlive) {
  const { terminalId, source, target, targetNeedles, anchorNeedles, landmarks } = job;
  const primaryNeedles = targetNeedles?.length ? targetNeedles : anchorNeedles;
  if (!primaryNeedles?.length) return;

  const sendScrollKey = (dir, useHalf) => {
    const key = dir < 0
      ? (useHalf ? "shift-up" : "pageup")
      : (useHalf ? "shift-down" : "pagedown");
    run("terminal.send_key", { keys: key, terminal: terminalId });
  };

  const runPass = async (needles) => {
    let snap = inspectAltScreen(terminalId, needles, landmarks);
    if (!snap) return false;

    // Already on screen? Gently frame if stuck in sticky header or sitting at the very bottom edge.
    if (snap.hit) {
      if (snap.hit.inStickyHeader) {
        sendScrollKey(-1, true);
        await sleep(cx, 55);
      } else if (snap.hit.row > Math.floor(snap.bodyEnd * 0.78)) {
        sendScrollKey(1, true);
        await sleep(cx, 55);
      }
      return true;
    }

    // Choose initial direction from visible chronological landmarks.
    let dir = -1; // default UP (older history)
    if (snap.minVisibleIdx <= snap.maxVisibleIdx) {
      if (target.idx < snap.minVisibleIdx) dir = -1;
      else if (target.idx > snap.maxVisibleIdx) dir = 1;
    }

    // Antigravity supports half-page scroll (shift-up/shift-down) for smoother motion;
    // other TUIs (e.g. Claude Code fullscreen) fall back to pageup/pagedown automatically.
    let useHalfPage = source === "antigravity";
    let reversed = false;
    let overshot = false;
    let stuckCount = 0;
    const MAX_STEPS = 56;

    for (let step = 0; step < MAX_STEPS && isAlive(); step++) {
      // Compute estimated chronological distance in entries to modulate speed (ease-out).
      let gap = 99;
      if (snap.minVisibleIdx <= snap.maxVisibleIdx) {
        if (target.idx < snap.minVisibleIdx) gap = snap.minVisibleIdx - target.idx;
        else if (target.idx > snap.maxVisibleIdx) gap = target.idx - snap.maxVisibleIdx;
        else gap = 0;
      }

      // Use full page only when far away during initial cruise; switch to half-page as we near target.
      const stepHalf = overshot ? true : (useHalfPage && (gap <= 4 || step < 2));
      sendScrollKey(dir, stepHalf);

      // Ease-out cadence: brisk glide while far, smoothly slowing down as we approach target.
      const delayMs = overshot
        ? 68
        : gap <= 1
          ? 70
          : gap <= 3
            ? 50
            : 32;
      await sleep(cx, delayMs);
      if (!isAlive()) return false;

      let next = inspectAltScreen(terminalId, needles, landmarks);
      if (!next) return false;

      // If TUI was still repainting, give it one brief extra beat before declaring unchanged.
      if (next.fingerprint === snap.fingerprint) {
        await sleep(cx, 42);
        if (!isAlive()) return false;
        next = inspectAltScreen(terminalId, needles, landmarks);
        if (!next) return false;
      }

      if (next.fingerprint === snap.fingerprint) {
        // If shift-up/down didn't scroll on the very first step, auto-fallback to pageup/pagedown.
        if (step === 0 && stepHalf) {
          useHalfPage = false;
          continue;
        }
        stuckCount++;
        if (stuckCount >= 2) {
          if (!reversed) {
            dir = -dir;
            reversed = true;
            stuckCount = 0;
            continue;
          }
          return false;
        }
        continue;
      }

      stuckCount = 0;
      snap = next;

      if (snap.hit) {
        if (snap.hit.inStickyHeader) {
          await sleep(cx, 55);
          if (isAlive()) sendScrollKey(-1, useHalfPage);
        }
        return true;
      }

      // Overshoot detection: if visible landmarks crossed past target.idx, smoothly step back.
      if (snap.minVisibleIdx <= snap.maxVisibleIdx) {
        if (dir < 0 && snap.maxVisibleIdx < target.idx) {
          dir = 1;
          overshot = true;
          reversed = true;
        } else if (dir > 0 && snap.minVisibleIdx > target.idx) {
          dir = -1;
          overshot = true;
          reversed = true;
        }
      }
    }
    return false;
  };

  const found = await runPass(primaryNeedles);
  if (!found && isAlive() && anchorNeedles?.length && primaryNeedles !== anchorNeedles) {
    await runPass(anchorNeedles);
  }
}

export async function runSmoothTerminalJump(job, cx, getGen) {
  if (!job?.terminalId) return;
  const myGen = getGen();
  const isAlive = () => getGen() === myGen && focused()?.terminal === job.terminalId;

  // Give the overlay one frame to dismiss and return focus to the chat pane.
  await sleep(cx, 28);
  if (getGen() !== myGen) return;

  if (focused()?.terminal !== job.terminalId) {
    run("pane.focus", { terminal: job.terminalId });
    await sleep(cx, 30);
  }
  if (!isAlive()) return;

  const pane = panes().find((p) => p.terminal === job.terminalId) ?? null;
  if (pane?.scroll) {
    await smoothScrollNormal(job, pane, cx, isAlive);
  } else {
    await smoothScrollAltScreen(job, cx, isAlive);
  }
}
