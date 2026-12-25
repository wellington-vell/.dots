// Icons, colors and wording the parts of the viewer share.

export const ghPickerViews = globalThis[Symbol.for("herdr.ghPickerViews.v1")] ??= new Map();

export const ICON = {
  prOpen: "assets/octicons/git-pull-request.svg",
  prMerged: "assets/octicons/git-merge.svg",
  prClosed: "assets/octicons/git-pull-request-closed.svg",
  prDraft: "assets/octicons/git-pull-request-draft.svg",
  issueOpen: "assets/octicons/issue-opened.svg",
  issueClosed: "assets/octicons/issue-closed.svg",
  copy: "assets/octicons/copy.svg",
  check: "assets/octicons/check.svg",
  smiley: "assets/octicons/smiley.svg",
  discussion: "assets/octicons/comment-discussion.svg",
  file: "assets/octicons/file.svg",
  fileDiff: "assets/octicons/file-diff.svg",
  external: "assets/octicons/link-external.svg",
  commit: "assets/octicons/git-commit.svg",
  repoPush: "assets/octicons/repo-push.svg",
  alert: "assets/octicons/alert.svg",
  x: "assets/octicons/x.svg",
  chevronDown: "assets/octicons/chevron-down.svg",
  chevronUp: "assets/octicons/chevron-up.svg",
  gear: "assets/octicons/gear.svg",
  bell: "assets/octicons/bell.svg",
  bellSlash: "assets/octicons/bell-slash.svg",
  lock: "assets/octicons/lock.svg",
  unlock: "assets/octicons/unlock.svg",
  gitBranch: "assets/octicons/git-branch.svg",
  stack: "assets/octicons/stack.svg",
  person: "assets/octicons/person.svg",
  tag: "assets/octicons/tag.svg",
  pencil: "assets/octicons/pencil.svg",
  milestone: "assets/octicons/milestone.svg",
  eye: "assets/octicons/eye.svg",
  table: "assets/octicons/table.svg",
  plusCircle: "assets/octicons/plus-circle.svg",
};

const GH_NAMED_COLOR = {
  GRAY: { dark: "#8b949e", light: "#59636e" },
  BLUE: { dark: "#4493f8", light: "#0969da" },
  GREEN: { dark: "#3fb950", light: "#1a7f37" },
  YELLOW: { dark: "#d29922", light: "#9a6700" },
  ORANGE: { dark: "#db6d28", light: "#bc4c00" },
  RED: { dark: "#f85149", light: "#cf222e" },
  PINK: { dark: "#db61a2", light: "#bf3989" },
  PURPLE: { dark: "#a371f7", light: "#8250df" },
};

export function ghNamedHex(color, isLight = false) {
  const c = String(color || "").toUpperCase();
  if (/^#?[0-9A-F]{6}$/.test(c)) return c.startsWith("#") ? c : `#${c}`;
  const entry = GH_NAMED_COLOR[c];
  if (!entry) return null;
  return isLight ? entry.light : entry.dark;
}

export function formatIsoDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[Number(m[2]) - 1];
  if (!mon) return String(iso || "");
  return `${mon} ${Number(m[3])}, ${m[1]}`;
}

export function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

export function formatRoleBadge(association, isAuthor) {
  if (isAuthor) return "Author";
  const a = String(association || "").toUpperCase();
  if (!a || a === "NONE") return "";
  return a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, " ");
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatCommitDate(isoOrMs) {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs || "");
  if (!ms) return "Unknown date";
  const d = new Date(ms);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}
