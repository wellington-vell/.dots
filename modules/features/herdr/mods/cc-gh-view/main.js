// Full-tab GitHub Issue & PR viewer with Markdown rendering, authenticated private-repo
// image display (including side-by-side comparison tables), inline animated-WebP video playback
// via ffmpeg (with Play/Pause + VLC), CI checks, comments/reviews, and PR diff inspection.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { spaces, panes, exec, theme, settings, props, run, checking, openOverlay, nextCommand } from "herdr";
import { parseRichBody, fetchMedia, prepareVideoClip } from "./media.js";
import Lightbox from "./lightbox.js";

const ghTabs = globalThis[Symbol.for("herdr.ghTabs.v1")] ??= new Map();
const ghCompare = globalThis[Symbol.for("herdr.ghComparePick.v1")] ??= { pick: null };

function cleanImageLabel(alt, headerLabel, url) {
  const a = String(alt || "").trim();
  const h = String(headerLabel || "").trim();
  const genericAlt = !a || /^(image|screenshot|img|capture|foto|photo|screen\s*shot.*)$/i.test(a);
  if (h && genericAlt) return h;
  if (h && a && h.toLowerCase() !== a.toLowerCase()) return `${h} — ${a}`;
  if (a) return a;
  if (h) return h;
  const raw = String(url || "").split("?")[0].split("/").pop() || "";
  if (!raw || raw.length > 44) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function ghTabKey(spaceId, p) {
  if (!p?.repoName || !p?.number) return null;
  return `${spaceId}:${p.repoName}:${p.kind || "issue"}:${p.number}`;
}

function ago(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

const openUrl = (url) => url && exec("xdg-open", [url]);

const PR_THREADS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$num) {
      reviewThreads(first:100) {
        nodes {
          id isResolved isOutdated startLine line
          resolvedBy { login }
          comments(first:1) { nodes { databaseId } }
        }
      }
    }
  }
}`;

function parseDiffHunkSnippet(diffHunk, startLine, endLine, side = "RIGHT") {
  if (!diffHunk) return [];
  const raw = String(diffHunk).split("\n");
  const hdr = raw[0]?.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  let oldLn = hdr ? Number(hdr[1]) : 1;
  let newLn = hdr ? Number(hdr[2]) : 1;
  const rows = [];
  for (let i = hdr ? 1 : 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line && i === raw.length - 1) continue;
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) {
      rows.push({ kind: "add", oldNum: null, newNum: newLn++, sign: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", oldNum: oldLn++, newNum: null, sign: "-", text: line.slice(1) });
    } else {
      rows.push({ kind: "ctx", oldNum: oldLn++, newNum: newLn++, sign: " ", text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  if (!rows.length) return [];
  let count = 4;
  if (startLine && endLine && endLine >= startLine) {
    count = Math.min(12, Math.max(4, endLine - startLine + 1));
  }
  return rows.slice(-count).map((r) => ({
    ...r,
    num: side === "LEFT" ? (r.oldNum ?? r.newNum) : (r.newNum ?? r.oldNum),
  }));
}

function parseDiffByFile(rawDiff) {
  const map = new Map();
  if (!rawDiff) return map;
  let cur = null, lines = [];
  const flush = () => { if (cur) map.set(cur, lines); };
  for (const line of rawDiff.split("\n")) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      flush();
      cur = m[2];
      lines = [];
      continue;
    }
    if (cur) lines.push(line);
  }
  flush();
  return map;
}

export default class GhView extends View {
  init(initialProps, cx) {
    this.p = initialProps ?? props() ?? {};
    if (this.p?.role === "lightbox") {
      this.lightbox = new Lightbox();
      this.lightbox.init(this.p, cx);
      return;
    }
    this.lightbox = null;
    this.handle = cx.focus_handle();
    this.width = 920;
    this.tab = "conversation"; // "conversation" | "files"
    this.loading = false;
    this.error = null;
    this.issue = null;
    this.pr = null;
    this.bodyParsed = { blocks: [], mediaList: [] };
    this.timeline = [];
    this.media = new Map();       // url -> { status: "loading"|"ready"|"error", data?, error? }
    this.playing = new Set();     // url -> currently playing inline animated WebP
    this.ended = new Set();       // url -> finished playing once (frozen on final frame)
    this.looping = new Set();     // url -> user explicitly opted into looping
    this.playStarted = new Map(); // url -> ms timestamp when current inline playback started
    this.converting = new Set();  // url -> currently running ffmpeg clip conversion
    this._imgDownAlt = false;
    this.showChecks = false;
    this.diffLoading = false;
    this.diffMap = null;
    this.openFiles = new Set();
    this.collapsedThreads = new Set();
    this.registerTab();
    if (checking()) return;
    cx.timer.every(120, (cx) => {
      if (this.playing.size === 0) return;
      const now = Date.now();
      for (const url of [...this.playing]) {
        const m = this.media.get(url)?.data;
        const clipDur = Math.min(m?.duration || 0, 60);
        const started = this.playStarted.get(url) ?? 0;
        if (clipDur > 0 && started > 0 && (now - started) / 1000 >= clipDur) {
          if (this.looping.has(url)) {
            this.restartVideo(url, m, cx);
          } else {
            this.playing.delete(url);
            this.playStarted.delete(url);
            this.ended.add(url);
          }
        }
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
      }
    });
    this.load(cx);
  }

  registerTab() {
    const space = spaces().find((s) => s.active);
    const activeTab = space?.tabs?.find((t) => t.active);
    const k = ghTabKey(space?.id ?? "", this.p);
    if (k && activeTab && panes().some((pn) => pn.tab === activeTab.id && pn.mod === "cc-gh-view")) {
      ghTabs.set(k, activeTab.id);
    }
  }

  load(cx) {
    const p = this.p;
    if (!p?.repoName || !p?.number) return;
    this.loading = true;
    this.error = null;
    const seq = (this.seq = (this.seq ?? 0) + 1);
    const [owner, repo] = p.repoName.split("/");
    const isPr = p.kind === "pr";
    const gh = (args) => exec("gh", args, { cwd: p.repo || undefined, timeout: 30_000 });

    cx.spawn(async (cx) => {
      try {
        const [tokenRes, issueRes, commentsRes, prRes, reviewsRes, reviewCommentsRes, threadsRes] = await Promise.all([
          gh(["auth", "token"]).catch(() => null),
          gh(["api", `repos/${owner}/${repo}/issues/${p.number}`, "-H", "Accept: application/vnd.github.full+json"]),
          gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/issues/${p.number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null),
          isPr
            ? gh(["pr", "view", String(p.number), "--repo", p.repoName, "--json",
                "state,isDraft,headRefName,baseRefName,additions,deletions,changedFiles,mergeable,reviewDecision,statusCheckRollup,files"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${p.number}/reviews?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${p.number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
            : Promise.resolve(null),
          isPr
            ? gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${repo}`, "-F", `num=${p.number}`, "-f", `query=${PR_THREADS_QUERY}`]).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (this.seq !== seq) return;
        if (issueRes.code !== 0) throw new Error((issueRes.stderr || `gh exited ${issueRes.code}`).trim().split("\n")[0]);

        const token = tokenRes?.code === 0 ? tokenRes.stdout.trim() : "";
        const issue = JSON.parse(issueRes.stdout || "{}");
        const comments = commentsRes?.code === 0 ? JSON.parse(commentsRes.stdout || "[]").flat() : [];
        const pr = prRes?.code === 0 ? JSON.parse(prRes.stdout || "null") : null;
        const restReviews = reviewsRes?.code === 0 ? JSON.parse(reviewsRes.stdout || "[]").flat() : [];
        const reviewComments = reviewCommentsRes?.code === 0 ? JSON.parse(reviewCommentsRes.stdout || "[]").flat() : [];
        const threadMeta = new Map();
        if (threadsRes?.code === 0) {
          try {
            const nodes = JSON.parse(threadsRes.stdout || "{}")?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
            for (const n of nodes) {
              const rootDbId = n?.comments?.nodes?.[0]?.databaseId;
              if (rootDbId) {
                threadMeta.set(rootDbId, {
                  isResolved: Boolean(n.isResolved),
                  isOutdated: Boolean(n.isOutdated),
                  resolvedBy: n.resolvedBy?.login ?? "",
                  startLine: n.startLine ?? null,
                  line: n.line ?? null,
                });
              }
            }
          } catch {}
        }

        const bodyParsed = parseRichBody(issue.body || "", issue.body_html || "");
        const allMedia = new Map();
        for (const m of bodyParsed.mediaList) allMedia.set(m.url, m);

        const timeline = [];
        for (const c of comments) {
          const parsed = parseRichBody(c.body || "", c.body_html || "");
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          timeline.push({
            id: `c-${c.id}`,
            kind: "comment",
            author: c.user?.login ?? "unknown",
            badge: c.author_association && c.author_association !== "NONE" ? c.author_association.toLowerCase() : "",
            at: Date.parse(c.created_at || "") || 0,
            parsed,
            url: c.html_url,
          });
        }

        // Group inline review comments into threads (root + replies via in_reply_to_id) with diff hunks.
        const rcById = new Map(reviewComments.map((c) => [c.id, c]));
        const rootOf = (c) => {
          let cur = c;
          const seen = new Set();
          while (cur?.in_reply_to_id && rcById.has(cur.in_reply_to_id) && !seen.has(cur.id)) {
            seen.add(cur.id);
            cur = rcById.get(cur.in_reply_to_id);
          }
          return cur;
        };

        const threadsByRoot = new Map();
        for (const rc of reviewComments) {
          const root = rootOf(rc);
          if (!root) continue;
          let th = threadsByRoot.get(root.id);
          if (!th) {
            const meta = threadMeta.get(root.id) ?? {};
            const line = root.line || root.original_line || meta.line || null;
            const startLine = root.start_line || root.original_start_line || meta.startLine || null;
            th = {
              id: `th-${root.id}`,
              kind: "thread",
              reviewId: root.pull_request_review_id ?? null,
              path: root.path || "",
              line,
              startLine,
              subjectType: root.subject_type || "line",
              hunk: parseDiffHunkSnippet(root.diff_hunk, startLine, line, root.side || "RIGHT"),
              isResolved: Boolean(meta.isResolved),
              isOutdated: Boolean(meta.isOutdated || (root.line == null && root.original_line != null)),
              resolvedBy: meta.resolvedBy || "",
              at: Date.parse(root.created_at || "") || 0,
              comments: [],
            };
            threadsByRoot.set(root.id, th);
          }
          const parsed = parseRichBody(rc.body || "", rc.body_html || "");
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          th.comments.push({
            id: `rc-${rc.id}`,
            author: rc.user?.login ?? "unknown",
            badge: rc.author_association && rc.author_association !== "NONE" ? rc.author_association.toLowerCase() : "",
            at: Date.parse(rc.created_at || "") || 0,
            parsed,
            url: rc.html_url,
          });
        }
        const collapsedThreads = new Set();
        const threadsByReview = new Map();
        const orphanThreads = [];
        for (const th of threadsByRoot.values()) {
          th.comments.sort((a, b) => a.at - b.at);
          if (th.isResolved) collapsedThreads.add(th.id);
          if (th.reviewId != null) {
            if (!threadsByReview.has(th.reviewId)) threadsByReview.set(th.reviewId, []);
            threadsByReview.get(th.reviewId).push(th);
          } else {
            orphanThreads.push(th);
          }
        }

        // Attach each review's inline threads directly under the review, matching GitHub's conversation order.
        const matchedReviewIds = new Set();
        for (const r of restReviews) {
          const threads = threadsByReview.get(r.id) ?? [];
          const hasBody = Boolean(r.body?.trim());
          const state = String(r.state || "COMMENTED").toUpperCase();
          if (!hasBody && state === "COMMENTED" && !threads.length) continue;
          matchedReviewIds.add(r.id);
          const parsed = hasBody ? parseRichBody(r.body || "", r.body_html || "") : { blocks: [], mediaList: [] };
          for (const m of parsed.mediaList) if (!allMedia.has(m.url)) allMedia.set(m.url, m);
          threads.sort((a, b) => a.at - b.at);
          timeline.push({
            id: `rev-${r.id}`,
            kind: "review",
            state,
            author: r.user?.login ?? "unknown",
            badge: r.author_association && r.author_association !== "NONE" ? r.author_association.toLowerCase() : "",
            at: Date.parse(r.submitted_at || "") || (threads[0]?.at ?? 0),
            parsed,
            threads,
          });
        }
        for (const [revId, list] of threadsByReview.entries()) {
          if (!matchedReviewIds.has(revId)) orphanThreads.push(...list);
        }
        for (const th of orphanThreads) timeline.push(th);
        timeline.sort((a, b) => a.at - b.at);

        this.issue = issue;
        this.pr = pr;
        this.bodyParsed = bodyParsed;
        this.timeline = timeline;
        this.collapsedThreads = collapsedThreads;
        this.loading = false;
        cx.notify();

        // Download & prepare media with concurrency limit of 4 so images/posters pop in progressively.
        const queue = [...allMedia.values()];
        for (const item of queue) {
          if (!this.media.has(item.url)) this.media.set(item.url, { status: "loading" });
        }
        if (queue.length) cx.notify();

        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length && this.seq === seq) {
            const item = queue.shift();
            try {
              const data = await fetchMedia(item, token);
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "ready", data });
              cx.notify();
              // Silently pre-encode clips (<= 60s) in the background so Play starts immediately without auto-looping.
              if (data.kind === "video" && data.duration > 0 && data.duration <= 60 && !data.clipRel) {
                this.startVideoClip(item.url, data, seq, cx, false);
              }
            } catch (e) {
              if (this.seq !== seq) return;
              this.media.set(item.url, { status: "error", error: String(e?.message ?? e).slice(0, 140) });
              cx.notify();
            }
          }
        });
        await Promise.all(workers);
      } catch (e) {
        if (this.seq === seq) {
          this.error = String(e?.message ?? e);
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  startVideoClip(url, data, seq, cx, autoPlay = true) {
    if (data.clipRel) {
      if (autoPlay) {
        this.ended.delete(url);
        this.playing.add(url);
        this.playStarted.set(url, Date.now());
      }
      cx.notify();
      return;
    }
    if (this.converting.has(url)) {
      if (autoPlay) this._playAfterConvert = (this._playAfterConvert ?? new Set()).add(url);
      return;
    }
    if (autoPlay) (this._playAfterConvert ??= new Set()).add(url);
    this.converting.add(url);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const updated = await prepareVideoClip(data);
        if (this.seq !== seq) return;
        this.media.set(url, { status: "ready", data: updated });
        if (this._playAfterConvert?.has(url)) {
          this._playAfterConvert.delete(url);
          this.ended.delete(url);
          this.playing.add(url);
          this.playStarted.set(url, Date.now());
        }
      } catch (e) {
        if (this.seq !== seq) return;
        this._playAfterConvert?.delete(url);
        const cur = this.media.get(url);
        if (cur?.data) this.media.set(url, { status: "ready", data: { ...cur.data, clipError: String(e?.message ?? e).slice(0, 120) } });
      } finally {
        this.converting.delete(url);
        cx.notify();
      }
    });
  }

  toggleVideo(url, data, cx) {
    if (this.playing.has(url)) {
      this.playing.delete(url);
      this.playStarted.delete(url);
      cx.notify();
      return;
    }
    this.ended.delete(url);
    this.startVideoClip(url, data, this.seq, cx, true);
  }

  restartVideo(url, data, cx) {
    this.ended.delete(url);
    if (!data?.clipRel) {
      this.startVideoClip(url, data, this.seq, cx, true);
      return;
    }
    this.playing.delete(url);
    this.playStarted.delete(url);
    cx.notify();
    cx.timer.after(40, (cx) => {
      this.ended.delete(url);
      this.playing.add(url);
      this.playStarted.set(url, Date.now());
      cx.notify();
    });
  }

  loadDiff(cx) {
    if (this.diffMap || this.diffLoading || !this.p?.repoName || !this.p?.number) return;
    this.diffLoading = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["pr", "diff", String(this.p.number), "--repo", this.p.repoName], { cwd: this.p.repo || undefined, timeout: 30_000 });
        if (this.seq !== seq) return;
        if (r.code === 0) this.diffMap = parseDiffByFile(r.stdout || "");
      } finally {
        if (this.seq === seq) {
          this.diffLoading = false;
          cx.notify();
        }
      }
    });
  }

  makeImageEntry(item, m, headerLabel = "") {
    if (m.kind === "video") {
      return {
        kind: "video",
        url: item.url,
        relPath: m.posterRel || m.clipRel,
        posterRel: m.posterRel || null,
        endRel: m.endRel || m.posterRel || null,
        clipRel: m.clipRel || null,
        absPath: m.absPath,
        width: m.width,
        height: m.height,
        duration: m.duration || 0,
        hasAudio: Boolean(m.hasAudio),
        alt: item.alt || "",
        label: cleanImageLabel(item.alt, headerLabel, item.url),
      };
    }
    return {
      kind: "image",
      url: item.url,
      relPath: m.relPath,
      absPath: m.absPath,
      width: m.width,
      height: m.height,
      alt: item.alt || "",
      label: cleanImageLabel(item.alt, headerLabel, item.url),
    };
  }

  collectReadyImages() {
    const out = [];
    const seen = new Set();
    const visit = (parsed) => {
      for (const b of parsed?.blocks ?? []) {
        if (b.type === "media") {
          for (const item of b.items ?? []) {
            if (seen.has(item.url)) continue;
            const e = this.media.get(item.url);
            if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
              seen.add(item.url);
              out.push(this.makeImageEntry(item, e.data, ""));
            }
          }
        } else if (b.type === "media_grid") {
          for (const row of b.rows ?? []) {
            row.forEach((cell, ci) => {
              const hdr = b.headers?.[ci] ?? "";
              for (const item of cell.media ?? []) {
                if (seen.has(item.url)) continue;
                const e = this.media.get(item.url);
                if (e?.status === "ready" && (e.data?.kind === "image" || (e.data?.kind === "video" && (e.data.clipRel || e.data.posterRel)))) {
                  seen.add(item.url);
                  out.push(this.makeImageEntry(item, e.data, hdr));
                }
              }
            });
          }
        }
      }
    };
    visit(this.bodyParsed);
    for (const t of this.timeline) {
      if (t.parsed) visit(t.parsed);
      if (t.kind === "review") {
        for (const th of t.threads ?? []) {
          for (const c of th.comments ?? []) visit(c.parsed);
        }
      } else if (t.kind === "thread") {
        for (const c of t.comments ?? []) visit(c.parsed);
      }
    }
    return out;
  }

  openLightbox(items) {
    const chosen = (items ?? []).filter((x) => x?.relPath).slice(0, 2);
    if (!chosen.length) return;
    const gallery = this.collectReadyImages();
    const seen = new Set(gallery.map((g) => g.url || g.relPath));
    // Ensure cross-tab picked image is also present in the gallery strip.
    for (const c of chosen) {
      const k = c.url || c.relPath;
      if (!seen.has(k)) {
        seen.add(k);
        gallery.unshift(c);
      }
    }
    const contextTitle = this.p?.repoName && this.p?.number ? `${this.p.repoName} #${this.p.number}` : "";
    openOverlay({
      mod: "cc-gh-view",
      kind: "dialog",
      frame: "none",
      width: 1,
      height: 1,
      props: { role: "lightbox", items: chosen, gallery, contextTitle },
    });
  }

  handleImageClick(entry, alt, cx) {
    const picked = ghCompare.pick;
    if (alt) {
      if (!picked) {
        ghCompare.pick = entry;
        this.handle.focus();
        cx.notify();
        return;
      }
      if (picked.url === entry.url) {
        ghCompare.pick = null;
        cx.notify();
        return;
      }
      ghCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    // Plain click: if a 1st compare image was staged via Alt+Click, complete the pair.
    if (picked && picked.url !== entry.url) {
      ghCompare.pick = null;
      cx.notify();
      this.openLightbox([picked, entry]);
      return;
    }
    if (picked) {
      ghCompare.pick = null;
      cx.notify();
    }
    this.openLightbox([entry]);
  }

  renderMediaItem(item, maxWidth, idPrefix, t, cx, headerLabel = "") {
    const entry = this.media.get(item.url);
    const wCap = Math.max(160, Math.floor(maxWidth));

    if (!entry || entry.status === "loading") {
      return h_flex().id(`${idPrefix}-load`).w(Math.min(wCap, 420)).h(44).px(12).gap(8).items_center().rounded(8)
        .bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.dim)
        .child(`Loading ${item.hint === "video" ? "video" : "media"}${item.alt ? `: ${item.alt}` : "…"}`);
    }

    if (entry.status === "error") {
      return h_flex().id(`${idPrefix}-err`).w_full().px(12).py(8).gap(8).items_center().rounded(8)
        .bg(t.raised).border_1().border_color(t.border).text_size(11.5)
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`${item.alt || "Media"} (${entry.error})`))
        .child(div().id(`${idPrefix}-ext`).flex_none().px(8).py(3).rounded(5).bg(t.background).border_1().border_color(t.border)
          .text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => openUrl(item.url)).child("Open in browser"));
    }

    const m = entry.data;

    if (m.kind === "image") {
      let drawW = Math.min(wCap, m.width);
      let drawH = Math.max(24, Math.round(drawW * (m.height / m.width)));
      const maxH = 540;
      if (drawH > maxH) {
        drawH = maxH;
        drawW = Math.max(48, Math.round(drawH * (m.width / m.height)));
      }
      const imgEntry = this.makeImageEntry(item, m, headerLabel);
      const picked = ghCompare.pick;
      const isPicked = Boolean(picked && picked.url === item.url);
      const hasOtherPick = Boolean(picked && picked.url !== item.url);
      const tip = isPicked
        ? "Selected (1/2) — Alt+Click to cancel · Click to open full screen"
        : hasOtherPick
          ? "Click to open side-by-side full screen with #1"
          : "Click: full screen · Alt+Click: select for side-by-side full screen";

      return v_flex().id(`${idPrefix}-imgbox`).flex_none().gap(4).items_start()
        .child(div().id(`${idPrefix}-img`).flex_none().relative().rounded(8).overflow_hidden().bg(t.chrome).cursor_pointer()
          .when(isPicked, (el) => el.border_2().border_color(t.accent))
          .when(!isPicked, (el) => el.border_1().border_color(t.border).hover((s) => s.border_color(t.accent)))
          .tooltip(tip)
          .on_mouse_down("left", (ev) => { this._imgDownAlt = Boolean(ev?.modifiers?.alt); })
          .on_click((ev, cx) => {
            const alt = Boolean(ev?.modifiers?.alt || this._imgDownAlt);
            this._imgDownAlt = false;
            this.handleImageClick(imgEntry, alt, cx);
          })
          .child(image(m.relPath).w(drawW).h(drawH).flex_none())
          .when(isPicked, (el) => el.child(
            div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(t.accent)
              .text_size(11).font_semibold().text_color(t.accent_foreground ?? "#ffffff")
              .child("1 · Compare")
          )))
        .child(h_flex().gap(10).items_center().text_size(11).text_color(t.dim)
          .when(Boolean(item.alt), (el) => el.child(div().truncate().child(item.alt)))
          .child(div().child(`${m.width}×${m.height}`))
          .child(div().id(`${idPrefix}-cmp`).cursor_pointer()
            .text_color(isPicked ? t.accent : t.dim)
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.handleImageClick(imgEntry, true, cx))
            .child(isPicked ? "Cancel compare" : hasOtherPick ? "Compare with #1" : "Compare (Alt+Click)"))
          .child(div().id(`${idPrefix}-open`).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click(() => exec("xdg-open", [m.absPath])).child("External")));
    }

    // Video player card with play-once inline GPU animated-WebP playback, progress bar, Play/Pause/Replay, Loop toggle, Fullscreen/Compare + VLC
    const playing = this.playing.has(item.url) && Boolean(m.clipRel);
    const ended = !playing && this.ended.has(item.url);
    const isLoop = this.looping.has(item.url);
    const converting = this.converting.has(item.url);
    const wantPlay = Boolean(this._playAfterConvert?.has(item.url));
    let drawW = Math.min(wCap, Math.min(820, m.width));
    let drawH = Math.max(80, Math.round(drawW * (m.height / m.width)));
    if (drawH > 500) {
      drawH = 500;
      drawW = Math.max(120, Math.round(drawH * (m.width / m.height)));
    }
    const visualRel = playing ? m.clipRel : ended ? (m.endRel || m.posterRel) : m.posterRel;
    const vidLabel = cleanImageLabel(item.alt, headerLabel, item.url) || "Video";
    const clipDur = Math.min(m.duration || 0, 60);
    const startedAt = this.playStarted.get(item.url) ?? 0;
    const elapsedSec = playing && clipDur > 0 && startedAt > 0
      ? Math.min(clipDur, (Date.now() - startedAt) / 1000)
      : ended ? clipDur : 0;
    const progressW = clipDur > 0
      ? Math.max(0, Math.min(drawW, Math.round((elapsedSec / clipDur) * drawW)))
      : 0;

    const vidLightboxEntry = (m.clipRel || m.posterRel)
      ? this.makeImageEntry(item, m, headerLabel)
      : null;
    const picked = ghCompare.pick;
    const isPicked = Boolean(picked && picked.url === item.url);
    const hasOtherPick = Boolean(picked && picked.url !== item.url);

    const btn = (id, label, primary, onClick) => div().id(id).flex_none().px(8).py(3).rounded(5).text_size(11).font_medium().border_1().cursor_pointer()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_click((_e, cx) => onClick(cx)).child(label);

    return v_flex().id(`${idPrefix}-vidbox`).flex_none().w(drawW + 2).rounded(8).overflow_hidden()
      .when(isPicked, (el) => el.border_2().border_color(t.accent))
      .when(!isPicked, (el) => el.border_1().border_color(t.border))
      .bg(t.chrome)
      // Player header bar
      .child(h_flex().px(10).py(6).gap(8).items_center().border_b(1).border_color(t.border).bg(t.raised)
        .child(div().flex_none().px(5).py(1).rounded(4).bg(`${t.accent}26`).text_size(9.5).font_semibold().text_color(t.accent).child("VIDEO"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(vidLabel))
        .when(m.width > 0 && m.height > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${m.width}×${m.height}`)))
        .when(converting && !wantPlay, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child("buffering…"))))
      // Video stage
      .child(div().id(`${idPrefix}-stage`).flex_none().relative().w(drawW).h(drawH).bg(t.background).cursor_pointer()
        .tooltip(playing ? "Click to stop" : ended ? "Click to replay" : "Click to play inline")
        .on_click((_e, cx) => this.toggleVideo(item.url, m, cx))
        .when(Boolean(visualRel), (el) => el.child(image(visualRel).w(drawW).h(drawH).flex_none()))
        .when(!visualRel, (el) => el.flex().items_center().justify_center().text_size(12).text_color(t.dim).child("Video ready — click Play or Open in VLC"))
        .when(!playing, (el) => el.child(
          div().absolute().inset_0().flex().items_center().justify_center().bg("#00000044")
            .child(div().px(14).py(7).rounded(20).bg("#000000cc").border_1().border_color("#ffffff33")
              .text_size(12.5).font_semibold().text_color("#ffffff")
              .child(converting && wantPlay ? "Preparing playback…" : ended ? "↺  Replay" : "▶  Play"))
        ))
        .when(isPicked, (el) => el.child(
          div().absolute().top(8).left(8).px(8).py(3).rounded(6).bg(t.accent)
            .text_size(11).font_semibold().text_color(t.accent_foreground ?? "#ffffff")
            .child("1 · Compare")
        )))
      // Playback progress track
      .child(div().flex_none().w(drawW).h(4).bg(t.background)
        .when(progressW > 0, (el) => el.child(div().w(progressW).h(4).bg(t.accent))))
      // Player controls bar
      .child(h_flex().px(10).py(7).gap(6).items_center().border_t(1).border_color(t.border).bg(t.chrome)
        .child(btn(`${idPrefix}-play`, converting && wantPlay ? "Preparing…" : playing ? "⏹ Stop" : ended ? "↺ Replay" : "▶ Play", !playing, (cx) => this.toggleVideo(item.url, m, cx)))
        .when(playing, (el) => el.child(btn(`${idPrefix}-rst`, "↺", false, (cx) => this.restartVideo(item.url, m, cx))))
        .child(btn(`${idPrefix}-loop`, isLoop ? "Loop: ON" : "Loop", isLoop, (cx) => {
          if (this.looping.has(item.url)) this.looping.delete(item.url);
          else this.looping.add(item.url);
          cx.notify();
        }))
        .when(m.duration > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(
          playing || ended
            ? `${fmtDur(elapsedSec)} / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
            : `0:00 / ${fmtDur(clipDur)}${m.duration > 60 ? ` (${fmtDur(m.duration)} total)` : ""}`
        )))
        .when(m.hasAudio, (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("audio in VLC")))
        .child(div().flex_1())
        .when(Boolean(vidLightboxEntry), (el) => el
          .child(btn(`${idPrefix}-cmp`, isPicked ? "Cancel" : hasOtherPick ? "Compare #1" : "Compare", false, (cx) => this.handleImageClick(vidLightboxEntry, true, cx)))
          .child(btn(`${idPrefix}-fs`, "⤢", false, () => this.openLightbox([vidLightboxEntry]))))
        .child(btn(`${idPrefix}-vlc`, "VLC", false, () => exec("vlc", [m.absPath])))
        .child(btn(`${idPrefix}-web`, "Browser", false, () => openUrl(item.url))))
      .when(Boolean(m.clipError), (el) => el.child(div().px(10).pb(6).text_size(11).text_color(t.blocked).child(m.clipError)));
  }

  renderBlocks(parsed, contentW, scopeId, t, cx) {
    const blocks = parsed?.blocks ?? [];
    if (!blocks.length) return [div().text_size(12.5).text_color(t.dim).child("No description provided.")];

    return blocks.map((b, idx) => {
      if (b.type === "md") {
        return div().id(`${scopeId}-md-${idx}`).flex_none().w_full().text_size(13.5).text_color(t.foreground).child(
          TextView.markdown(`${scopeId}-tv-${idx}`, b.text)
            .selectable(true)
            .on_link_click((url) => openUrl(url))
        );
      }
      if (b.type === "media") {
        return v_flex().id(`${scopeId}-m-${idx}`).flex_none().w_full().gap(10).children(
          b.items.map((item, j) => this.renderMediaItem(item, contentW, `${scopeId}-m-${idx}-${j}`, t, cx))
        );
      }
      if (b.type === "media_grid") {
        const cols = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
        const cellW = Math.max(160, Math.floor((contentW - 24 - (cols - 1) * 12) / cols));
        return v_flex().id(`${scopeId}-g-${idx}`).flex_none().w_full().rounded(8).border_1().border_color(t.border).overflow_hidden().bg(t.chrome)
          .child(h_flex().w_full().px(10).py(6).gap(12).border_b(1).border_color(t.border).bg(t.raised)
            .children(b.headers.map((h, ci) => div().id(`${scopeId}-gh-${idx}-${ci}`).flex_1().min_w(0).text_size(12).font_semibold().text_color(t.foreground).child(h))))
          .children(b.rows.map((row, ri) =>
            h_flex().id(`${scopeId}-gr-${idx}-${ri}`).w_full().p(10).gap(12).items_start()
              .when(ri > 0, (el) => el.border_t(1).border_color(t.border))
              .children(row.map((cell, ci) =>
                v_flex().id(`${scopeId}-gc-${idx}-${ri}-${ci}`).flex_1().min_w(0).gap(6)
                  .children(cell.media.map((item, mi) => this.renderMediaItem(item, cellW, `${scopeId}-gc-${idx}-${ri}-${ci}-${mi}`, t, cx, b.headers?.[ci] ?? "")))
                  .when(Boolean(cell.text), (el) => el.child(div().text_size(12).text_color(t.muted).child(cell.text)))
              ))
          ));
      }
      return div();
    });
  }

  renderThreadCard(th, maxWidth, t, cx) {
    const collapsed = this.collapsedThreads.has(th.id);
    const mono = settings().font_family ?? "JetBrains Mono";
    const loc = th.subjectType === "file"
      ? "file"
      : th.startLine && th.line && th.startLine !== th.line
        ? `:${th.startLine}–${th.line}`
        : th.line ? `:${th.line}` : "";

    return v_flex().id(th.id).flex_none().w_full().rounded(10).border_1().border_color(t.border).bg(t.background).overflow_hidden()
      // Collapsible file header (matches GitHub's review thread box)
      .child(h_flex().id(`${th.id}-hdr`).flex_none().px(12).py(8).gap(8).items_center().bg(t.chrome)
        .when(!collapsed, (el) => el.border_b(1).border_color(t.border))
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.collapsedThreads.has(th.id)) this.collapsedThreads.delete(th.id);
          else this.collapsedThreads.add(th.id);
          cx.notify();
        })
        .child(div().flex_none().w(12).text_size(11).text_color(t.dim).child(collapsed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12).text_color(t.foreground).child(th.path || "File"))
        .when(Boolean(loc), (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).font_family(mono).text_size(10.5).text_color(t.dim).child(loc)))
        .when(th.isOutdated, (el) => el.child(div().flex_none().px(6).py(1).rounded(4).bg(`${t.working}26`).text_size(10).font_medium().text_color(t.working).child("Outdated")))
        .when(th.isResolved, (el) => el.child(div().flex_none().px(6).py(1).rounded(4).bg(`${t.done}26`).text_size(10).font_medium().text_color(t.done).child("Resolved")))
        .when(collapsed, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim)
          .child(`${th.comments.length} comment${th.comments.length === 1 ? "" : "s"}`))))
      // Diff hunk snippet
      .when(!collapsed && th.hunk.length > 0, (el) => el.child(
        v_flex().flex_none().w_full().py(4).bg(t.chrome).border_b(1).border_color(t.border).font_family(mono).text_size(11.5)
          .children(th.hunk.map((row, ri) => {
            const isAdd = row.kind === "add";
            const isDel = row.kind === "del";
            return h_flex().id(`${th.id}-hk-${ri}`).w_full().px(10).py(1).gap(8).items_start()
              .when(isAdd, (x) => x.bg(`${t.ansi2}1f`))
              .when(isDel, (x) => x.bg(`${t.ansi1}1f`))
              .child(div().flex_none().w(36).text_right().text_size(11).text_color(t.dim).child(row.num != null ? String(row.num) : ""))
              .child(div().flex_none().w(10).text_color(isAdd ? t.done : isDel ? t.blocked : t.dim).child(row.sign))
              .child(div().flex_1().min_w(0).text_color(isAdd || isDel ? t.foreground : t.muted).child(row.text || " "));
          }))
      ))
      // Thread comments (root + replies stacked cleanly inside the card)
      .when(!collapsed, (el) => el.child(
        v_flex().flex_none().w_full().children(th.comments.map((c, ci) =>
          v_flex().id(c.id).flex_none().w_full().p(14).gap(8)
            .when(ci > 0, (x) => x.border_t(1).border_color(t.border))
            .child(h_flex().gap(8).items_center().text_size(12)
              .child(div().font_semibold().text_color(t.foreground).child(c.author))
              .when(Boolean(c.badge), (b) => b.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(c.badge)))
              .child(div().text_color(t.dim).child(ago(c.at))))
            .when(c.parsed.blocks.length > 0, (b) => b.child(
              v_flex().flex_none().gap(10).children(this.renderBlocks(c.parsed, maxWidth - 28, c.id, t, cx))
            ))
        ))
      ));
  }

  renderFilesTab(t, cx) {
    const files = this.pr?.files ?? [];
    if (!files.length) return div().p(24).text_color(t.dim).child("No changed files");

    return v_flex().flex_none().w_full().max_w(980).gap(8).children(files.map((f, idx) => {
      const open = this.openFiles.has(f.path);
      const diffLines = this.diffMap?.get(f.path) ?? null;
      const badge = f.changeType === "ADDED" ? ["A", t.done] : f.changeType === "DELETED" ? ["D", t.blocked] : f.changeType === "RENAMED" ? ["R", t.accent] : ["M", t.working];
      return v_flex().id(`prf-${idx}`).flex_none().w_full().rounded(8).border_1().border_color(t.border).bg(t.background).overflow_hidden()
        .child(h_flex().id(`prfh-${idx}`).px(12).py(8).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (open) this.openFiles.delete(f.path);
            else { this.openFiles.add(f.path); this.loadDiff(cx); }
            cx.notify();
          })
          .child(div().w(16).flex_none().text_size(11).font_semibold().text_color(badge[1]).child(badge[0]))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().child(f.path))
          .when(f.additions > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.done).child(`+${f.additions}`)))
          .when(f.deletions > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.blocked).child(`−${f.deletions}`)))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(open ? "hide" : "diff")))
        .when(open, (el) => el.child(
          v_flex().border_t(1).border_color(t.border).bg(t.chrome).py(4).font_family(settings().font_family ?? "JetBrains Mono").text_size(12)
            .when(this.diffLoading && !diffLines, (d) => d.child(div().px(12).py(8).text_color(t.dim).child("Loading diff…")))
            .when(!this.diffLoading && !diffLines, (d) => d.child(div().px(12).py(8).text_color(t.dim).child("No text diff available")))
            .when(Boolean(diffLines), (d) => d.children(diffLines.slice(0, 400).map((line, li) => {
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              const isHunk = line.startsWith("@@");
              return div().id(`dl-${idx}-${li}`).w_full().px(12).py(1)
                .when(isAdd, (x) => x.bg(`${t.ansi2}1a`).text_color(t.foreground))
                .when(isDel, (x) => x.bg(`${t.ansi1}1a`).text_color(t.foreground))
                .when(isHunk, (x) => x.bg(t.raised).text_color(t.dim))
                .when(!isAdd && !isDel && !isHunk, (x) => x.text_color(t.muted))
                .child(line || " ");
            })))
            .when((diffLines?.length ?? 0) > 400, (d) => d.child(div().px(12).py(6).text_color(t.dim).child(`… ${diffLines.length - 400} more lines (open in browser for full diff)`)))
        ));
    }));
  }

  render(cx) {
    if (this.lightbox) return this.lightbox.render(cx);
    const t = theme();
    const p = this.p;
    const isPr = p.kind === "pr" || Boolean(this.issue?.pull_request);
    const state = this.pr?.state || (this.issue?.state || "open").toUpperCase();
    const isDraft = Boolean(this.pr?.isDraft);
    const stateBadge = isDraft ? ["DRAFT", t.dim]
      : state === "MERGED" ? ["MERGED", t.ansi5 ?? t.accent]
      : state === "CLOSED" ? ["CLOSED", t.blocked]
      : ["OPEN", t.done];

    const contentW = Math.min(Math.max(360, this.width - 68), 920);
    const title = this.issue?.title ?? p.title ?? `#${p.number ?? ""}`;
    const labels = this.issue?.labels ?? [];
    const checks = this.pr?.statusCheckRollup ?? [];
    const failedChecks = checks.filter((c) => ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR"].includes((c.conclusion || c.state || "").toUpperCase()));
    const pendingChecks = checks.filter((c) => (c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || (c.state || "").toUpperCase() === "PENDING");

    const headerBtn = (id, label, onClick) => div().id(id).px(9).h(24).flex().items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover)).text_size(11.5).text_color(t.foreground).on_click((_e, cx) => onClick(cx)).child(label);

    const tabBtn = (id, label) => {
      const on = this.tab === id;
      return div().id(`gtab-${id}`).px(10).h(24).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_medium())
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.tab = id;
          if (id === "files") this.loadDiff(cx);
          cx.notify();
        }).child(label);
    };

    const labelPill = (l, key) => {
      const hex = l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null;
      return div().id(key).px(7).py(1).rounded(9).text_size(10.5).font_medium()
        .bg(hex ? `${hex}26` : t.raised).border_1().border_color(hex ? `${hex}66` : t.border).text_color(hex ?? t.muted)
        .child(l.name);
    };

    const picked = ghCompare.pick;

    const convCount = this.timeline.reduce((n, item) => {
      if (item.kind === "review") return n + (item.parsed.blocks.length > 0 ? 1 : 0) + (item.threads ?? []).reduce((s, th) => s + th.comments.length, 0);
      if (item.kind === "thread") return n + item.comments.length;
      return n + 1;
    }, 0);

    return v_flex().id("gh-view").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((ev, cx) => {
        if (ev.key === "escape" && ghCompare.pick) {
          ghCompare.pick = null;
          cx.stop_propagation();
          cx.notify();
        }
      })
      .on_size_change(({ width }, cx) => {
        const next = Math.round(width / settings().zoom);
        if (Math.abs(next - this.width) > 4) { this.width = next; cx.notify(); }
      })
      // Top header bar
      .child(h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().px(7).py(2).rounded(10).bg(`${stateBadge[1]}26`).border_1().border_color(`${stateBadge[1]}66`)
          .text_size(10.5).font_semibold().text_color(stateBadge[1]).child(stateBadge[0]))
        .child(div().font_semibold().text_size(13).child(`#${p.number ?? ""}`))
        .child(div().text_size(12).text_color(t.dim).truncate().child(String(p.repoName ?? "")))
        .when(isPr && Boolean(this.pr), (el) => el.child(h_flex().ml(8).gap(3)
          .child(tabBtn("conversation", `Conversation${convCount ? ` (${convCount})` : ""}`))
          .child(tabBtn("files", `Files (${this.pr.changedFiles ?? this.pr.files?.length ?? 0})`))))
        .child(div().flex_1())
        .when(Boolean(this.issue?.html_url || p.url), (el) => el.child(headerBtn("ghv-web", "Open in Browser", () => openUrl(this.issue?.html_url || p.url))))
        .child(headerBtn("ghv-reload", "↻", (cx) => this.load(cx))))
      // Main scrollable body
      .child(div().flex_1().min_h(0).w_full().overflow_hidden().child(
        v_flex().id("gh-view-scroll").size_full().overflow_y_scrollbar().px(24).py(18).gap(16).items_center()
        .when(this.loading && !this.issue, (el) => el.child(div().p(24).text_color(t.dim).child("Loading from GitHub…")))
        .when(Boolean(this.error), (el) => el.child(div().p(14).w_full().max_w(980).rounded(8).bg(t.raised).border_1().border_color(t.blocked)
          .text_color(t.blocked).child(`Couldn't load: ${this.error}`)))
        .when(Boolean(this.issue), (el) => el
          // Title & metadata block
          .child(v_flex().flex_none().w_full().max_w(980).gap(8)
            .child(div().text_size(19).font_semibold().line_height(1.3).child(title))
            .child(h_flex().gap(10).flex_wrap().items_center().text_size(12).text_color(t.muted)
              .child(div().font_medium().text_color(t.foreground).child(this.issue.user?.login ?? ""))
              .child(div().text_color(t.dim).child(`opened ${ago(this.issue.created_at)}`))
              .when(Boolean(this.pr?.headRefName), (x) => x.child(div().px(6).py(1).rounded(5).bg(t.raised).text_size(11.5).text_color(t.foreground)
                .child(`${this.pr.headRefName} → ${this.pr.baseRefName}`)))
              .when(Boolean(this.pr), (x) => x.child(h_flex().gap(5).text_size(12)
                .child(div().text_color(t.done).child(`+${this.pr.additions ?? 0}`))
                .child(div().text_color(t.blocked).child(`−${this.pr.deletions ?? 0}`)))))
            .when(labels.length > 0, (x) => x.child(h_flex().gap(5).flex_wrap().children(labels.map((l, i) => labelPill(l, `ghvl-${i}`))))))
          // Conversation tab
          .when(this.tab === "conversation", (conv) => conv
            // Issue / PR description card
            .child(v_flex().flex_none().w_full().max_w(980).rounded(10).border_1().border_color(t.border).bg(t.background).overflow_hidden()
              .child(h_flex().flex_none().px(14).py(8).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
                .child(div().font_semibold().text_color(t.foreground).child(this.issue.user?.login ?? ""))
                .child(div().text_color(t.dim).child(`commented ${ago(this.issue.created_at)}`)))
              .child(v_flex().flex_none().p(16).gap(12).children(this.renderBlocks(this.bodyParsed, contentW - 32, "body", t, cx))))
            // PR CI checks summary card
            .when(checks.length > 0, (ck) => ck.child(
              v_flex().flex_none().w_full().max_w(980).rounded(10).border_1().border_color(t.border).bg(t.chrome).overflow_hidden()
                .child(h_flex().id("ghv-checks-toggle").px(14).py(9).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => { this.showChecks = !this.showChecks; cx.notify(); })
                  .child(div().size(8).rounded(4).bg(failedChecks.length ? t.blocked : pendingChecks.length ? t.working : t.done))
                  .child(div().flex_1().text_size(12.5).font_medium().child(
                    failedChecks.length ? `${failedChecks.length} of ${checks.length} checks failed`
                      : pendingChecks.length ? `${pendingChecks.length} of ${checks.length} checks running`
                      : `All ${checks.length} checks passed`
                  ))
                  .child(div().text_size(11).text_color(t.dim).child(this.showChecks ? "hide" : "show")))
                .when(this.showChecks, (list) => list.child(v_flex().border_t(1).border_color(t.border).children(
                  checks.map((c, ci) => {
                    const res = (c.conclusion || c.state || "").toUpperCase();
                    const bad = ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR"].includes(res);
                    const pend = (c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || res === "PENDING";
                    const url = c.detailsUrl || c.targetUrl;
                    return h_flex().id(`chk-${ci}`).px(14).py(6).gap(8).items_center().text_size(12)
                      .when(Boolean(url), (u) => u.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openUrl(url)))
                      .child(div().w(14).text_color(bad ? t.blocked : pend ? t.working : t.done).child(bad ? "✗" : pend ? "⋯" : "✓"))
                      .child(div().flex_1().min_w(0).truncate().child(c.name || c.context || "check"))
                      .child(div().text_size(11).text_color(t.dim).child((c.conclusion || c.status || c.state || "").toLowerCase()));
                  })
                )))
            ))
            // Comments, Reviews, and nested Review Threads timeline
            .children(this.timeline.map((item) => {
              if (item.kind === "thread") {
                return div().id(`${item.id}-wrap`).flex_none().w_full().max_w(980)
                  .child(this.renderThreadCard(item, contentW, t, cx));
              }
              if (item.kind === "review") {
                const revColor = item.state === "APPROVED" ? t.done : item.state === "CHANGES_REQUESTED" ? t.blocked : t.muted;
                const actionText = item.state === "APPROVED" ? "approved these changes"
                  : item.state === "CHANGES_REQUESTED" ? "requested changes"
                  : item.parsed.blocks.length > 0 ? "left a comment"
                  : "reviewed";
                const hasBody = item.parsed.blocks.length > 0;
                const showReviewCard = hasBody || item.state !== "COMMENTED";
                const threads = item.threads ?? [];
                return v_flex().id(item.id).flex_none().w_full().max_w(980).gap(10)
                  .when(showReviewCard, (el) => el.child(
                    v_flex().flex_none().w_full().rounded(10).border_1().border_color(t.border).bg(t.background).overflow_hidden()
                      .child(h_flex().px(14).py(8).gap(8).items_center().bg(t.chrome)
                        .when(hasBody, (h) => h.border_b(1).border_color(t.border))
                        .text_size(12)
                        .child(div().font_semibold().text_color(t.foreground).child(item.author))
                        .when(item.state !== "COMMENTED", (r) => r.child(div().px(6).py(1).rounded(4).bg(`${revColor}26`).text_size(10.5).font_semibold().text_color(revColor)
                          .child(item.state.replace(/_/g, " ").toLowerCase())))
                        .when(item.state === "COMMENTED", (r) => r.child(div().text_color(t.dim).child(actionText)))
                        .child(div().text_color(t.dim).child(ago(item.at)))
                        .child(div().flex_1()))
                      .when(hasBody, (b) => b.child(
                        v_flex().flex_none().p(14).gap(10).children(this.renderBlocks(item.parsed, contentW - 28, item.id, t, cx))
                      ))
                  ))
                  .when(!showReviewCard && threads.length > 0, (el) => el.child(
                    h_flex().flex_none().px(4).gap(6).items_center().text_size(12).text_color(t.dim)
                      .child(div().font_semibold().text_color(t.foreground).child(item.author))
                      .child(div().child("reviewed"))
                      .child(div().child(ago(item.at)))
                  ))
                  .when(threads.length > 0, (el) => el.child(
                    v_flex().flex_none().w_full().pl(16).ml(6).border_l(2).border_color(t.border).gap(10)
                      .children(threads.map((th) => this.renderThreadCard(th, contentW - 24, t, cx)))
                  ));
              }
              return v_flex().id(item.id).flex_none().w_full().max_w(980).rounded(10).border_1().border_color(t.border).bg(t.background).overflow_hidden()
                .child(h_flex().px(14).py(8).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
                  .child(div().font_semibold().text_color(t.foreground).child(item.author))
                  .when(Boolean(item.badge), (b) => b.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(item.badge)))
                  .child(div().text_color(t.dim).child(ago(item.at)))
                  .child(div().flex_1()))
                .when(item.parsed.blocks.length > 0, (b) => b.child(
                  v_flex().flex_none().p(14).gap(10).children(this.renderBlocks(item.parsed, contentW - 28, item.id, t, cx))
                ));
            })))
          // Files Changed tab
          .when(this.tab === "files", (f) => f.child(this.renderFilesTab(t, cx))))))
      // Bottom compare status bar when 1st image has been Alt+Clicked
      .when(Boolean(picked), (el) => el.child(
        h_flex().id("ghv-compare-bar").h(44).flex_none().w_full().px(16).gap(10).items_center()
          .bg(t.chrome).border_t(1).border_color(t.accent)
          .when(Boolean(picked.relPath), (b) => b.child(
            div().flex_none().w(36).h(26).rounded(4).overflow_hidden().border_1().border_color(t.accent).bg("#000000")
              .child(image(picked.relPath).w(36).h(26).flex_none())
          ))
          .child(div().flex_none().px(7).py(2).rounded(5).bg(t.accent)
            .text_size(10.5).font_semibold().text_color(t.accent_foreground ?? "#ffffff")
            .child("1 / 2"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground)
            .child(`${picked.label ? `"${picked.label}" selected — ` : ""}Click (or Alt+Click) a 2nd image to open side-by-side full screen`))
          .child(headerBtn("ghv-cmp-solo", "Open solo", (cx) => {
            const p0 = ghCompare.pick;
            ghCompare.pick = null;
            cx.notify();
            if (p0) this.openLightbox([p0]);
          }))
          .child(headerBtn("ghv-cmp-cancel", "Cancel (Esc)", (cx) => {
            ghCompare.pick = null;
            cx.notify();
          }))
      ));
  }
}
