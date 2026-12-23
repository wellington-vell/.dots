// GitHub-style query parsing, instant local matching, context-aware auto-suggest,
// and lightweight GraphQL queries for github-panel.

export const TRANSIENT_ERROR = /HTTP 50[234]|Gateway Time-?out|Bad Gateway|Service Unavailable/i;

export const GH_META_QUERY = `query($owner:String!, $name:String!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    labels(first:100, orderBy:{field:NAME, direction:ASC}) { nodes { name color } }
    assignableUsers(first:100) { nodes { login name } }
    milestones(first:30, states:OPEN) { nodes { title } }
    refs(refPrefix:"refs/heads/", first:30) { nodes { name } }
  }
}`;

// Uses checkRunCountsByState / statusContextCountsByState instead of enumerating every CheckRun node
// (orders of magnitude faster and smaller on GitHub's GraphQL API).
const PR_NODE_FIELDS = `
  number title url state isDraft headRefName baseRefName additions deletions updatedAt reviewDecision
  stackEntry { position }
  stack { number size }
  author { login }
  assignees(first:10) { nodes { login } }
  reviewRequests(first:10) { nodes { requestedReviewer { ... on User { login } } } }
  labels(first:10) { nodes { name color } }
  commits(last:1) { nodes { commit { statusCheckRollup { contexts {
    checkRunCountsByState { state count }
    statusContextCountsByState { state count }
  } } } } }
`;

const ISSUE_NODE_FIELDS = `
  number title url state updatedAt
  author { login }
  assignees(first:10) { nodes { login } }
  labels(first:10) { nodes { name color } }
  comments { totalCount }
  closedByPullRequestsReferences(first:10) { nodes { number title state isDraft url } }
`;

export const GH_PR_PAGE_QUERY = `query($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, after:$after, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${PR_NODE_FIELDS} }
    }
  }
}`;

export const GH_ISSUE_PAGE_QUERY = `query($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    issues(states:OPEN, first:$first, after:$after, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_NODE_FIELDS} }
    }
  }
}`;

export const GH_SEARCH_QUERY = `query($q:String!, $first:Int!, $after:String) {
  search(query:$q, type:ISSUE, first:$first, after:$after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest { ${PR_NODE_FIELDS} }
      ... on Issue { ${ISSUE_NODE_FIELDS} }
    }
  }
}`;

const CHECK_PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const CHECK_FAIL = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "ERROR"]);

export function countChecks(contexts) {
  const counts = { pass: 0, fail: 0, pending: 0 };
  if (!contexts) return { ci: "none", checks: counts, failed: [] };
  // Support both lightweight *CountsByState and legacy contexts.nodes shape.
  const byState = [
    ...(contexts.checkRunCountsByState ?? []),
    ...(contexts.statusContextCountsByState ?? []),
  ];
  if (byState.length > 0) {
    for (const { state, count } of byState) {
      if (!count) continue;
      const st = String(state || "").toUpperCase();
      counts[CHECK_PASS.has(st) ? "pass" : CHECK_FAIL.has(st) ? "fail" : "pending"] += count;
    }
    const ci = counts.fail > 0 ? "fail" : counts.pending > 0 ? "pending" : counts.pass > 0 ? "pass" : "none";
    return { ci, checks: counts, failed: [] };
  }
  const nodes = contexts.nodes ?? [];
  if (!nodes.length) return { ci: "none", checks: counts, failed: [] };
  const failed = [];
  for (const c of nodes) {
    const result = (c.conclusion || c.state || "").toUpperCase();
    if (CHECK_FAIL.has(result)) {
      counts.fail++;
      failed.push({ name: c.name || c.context || "check", url: c.detailsUrl || c.targetUrl || null });
    } else if ((c.__typename === "CheckRun" && (c.status || "").toUpperCase() !== "COMPLETED") || result === "PENDING" || result === "EXPECTED") {
      counts.pending++;
    } else {
      counts.pass++;
    }
  }
  const ci = counts.fail > 0 ? "fail" : counts.pending > 0 ? "pending" : counts.pass > 0 ? "pass" : "none";
  return { ci, checks: counts, failed };
}

const COMMON_QUALIFIERS = [
  { key: "label", desc: "Filter by label" },
  { key: "author", desc: "Filter by author" },
  { key: "assignee", desc: "Filter by assignee" },
  { key: "is", desc: "open, closed, draft, merged" },
  { key: "sort", desc: "Order results" },
  { key: "no", desc: "Missing label, assignee or milestone" },
  { key: "mentions", desc: "Mentions a user" },
  { key: "involves", desc: "Author, assignee, commenter or mentioned" },
  { key: "commenter", desc: "Commented by user" },
  { key: "milestone", desc: "Filter by milestone" },
  { key: "in", desc: "Search in title, body or comments" },
  { key: "linked", desc: "Has linked PR or issue" },
];

const PR_QUALIFIERS = [
  { key: "review", desc: "none, required, approved, changes_requested" },
  { key: "review-requested", desc: "Review requested from user" },
  { key: "reviewed-by", desc: "Reviewed by user" },
  { key: "draft", desc: "true or false" },
  { key: "base", desc: "Target base branch" },
  { key: "head", desc: "Source head branch" },
  { key: "status", desc: "CI status (success, failure, pending)" },
];

const USER_KEYS = new Set(["author", "assignee", "mentions", "involves", "commenter", "reviewed-by", "review-requested"]);

const STATIC_VALUES = {
  state: [
    { val: "open", desc: "Open items" },
    { val: "closed", desc: "Closed items" },
  ],
  draft: [
    { val: "true", desc: "Draft pull requests" },
    { val: "false", desc: "Ready for review" },
  ],
  review: [
    { val: "none", desc: "No reviews yet" },
    { val: "required", desc: "Review required" },
    { val: "approved", desc: "Approved pull requests" },
    { val: "changes_requested", desc: "Changes requested" },
  ],
  status: [
    { val: "success", desc: "All checks passed" },
    { val: "failure", desc: "Failed checks" },
    { val: "pending", desc: "Pending checks" },
  ],
  no: [
    { val: "label", desc: "Without any label" },
    { val: "assignee", desc: "Unassigned" },
    { val: "milestone", desc: "Without milestone" },
    { val: "project", desc: "Not in a project" },
  ],
  in: [
    { val: "title", desc: "Match in title" },
    { val: "body", desc: "Match in description" },
    { val: "comments", desc: "Match in comments" },
  ],
  linked: [
    { val: "pr", desc: "Linked to a pull request" },
    { val: "issue", desc: "Linked to an issue" },
  ],
  sort: [
    { val: "updated-desc", desc: "Recently updated" },
    { val: "created-desc", desc: "Newest first" },
    { val: "created-asc", desc: "Oldest first" },
    { val: "updated-asc", desc: "Least recently updated" },
    { val: "comments-desc", desc: "Most commented" },
    { val: "comments-asc", desc: "Least commented" },
    { val: "reactions-desc", desc: "Most reactions" },
  ],
};

export function quoteIfNeeded(s) {
  const text = String(s ?? "");
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

export function normalizeQuery(q) {
  return String(q ?? "").trim().replace(/\s+/g, " ");
}

export function isDefaultView(rawQuery) {
  const q = normalizeQuery(rawQuery).toLowerCase();
  return q === "" || q === "is:open" || q === "state:open";
}

export function hasExplicitState(rawQuery) {
  return /(?:^|\s)-?(?:is:(?:open|closed|merged|unmerged|all)|state:(?:open|closed|all))\b/i.test(rawQuery);
}

export function buildSearchQuery(repoSlug, tab, rawQuery) {
  const q = normalizeQuery(rawQuery);
  const parts = [`repo:${repoSlug}`];

  // Scope to PRs or Issues unless the user explicitly specified one.
  if (!/(?:^|\s)-?(?:is|type):(?:pr|issue)\b/i.test(q)) {
    parts.push(tab === "prs" ? "is:pr" : "is:issue");
  }

  // Default to open unless the user typed an explicit state qualifier (e.g. is:closed, is:merged, is:all).
  if (!hasExplicitState(q)) {
    parts.push("is:open");
  }

  // Strip synthetic `is:all` / `state:all` (GitHub returns all states when no state qualifier is sent).
  const cleaned = q
    .replace(/(?:^|\s)(?:is|state):all\b/gi, "")
    .replace(/(^|\s)#(\d+)(?=\s|$)/g, "$1$2")
    .trim();

  if (cleaned) parts.push(cleaned);
  return parts.join(" ");
}

// Toggle a `label:<name>` token inside a raw query string (for clickable label pills on rows).
export function toggleLabelInQuery(rawQuery, labelName) {
  const formatted = quoteIfNeeded(labelName);
  const token = `label:${formatted}`;
  const target = labelName.toLowerCase();
  const tokens = tokenizeQuery(rawQuery);
  let removed = false;
  const kept = [];
  for (const t of tokens) {
    if (!t.neg && t.key === "label" && t.val.toLowerCase() === target) {
      removed = true;
      continue;
    }
    kept.push(t.raw);
  }
  if (!removed) kept.push(token);
  return kept.join(" ");
}

// Tokenize a GitHub search query respecting double-quoted values and leading `-` negation.
export function tokenizeQuery(rawQuery) {
  const str = String(rawQuery ?? "");
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) break;
    const start = i;
    while (i < str.length && !/\s/.test(str[i])) {
      if (str[i] === '"') {
        i++;
        while (i < str.length && str[i] !== '"') {
          if (str[i] === "\\" && i + 1 < str.length) i += 2;
          else i++;
        }
        if (i < str.length) i++;
      } else {
        i++;
      }
    }
    const raw = str.slice(start, i);
    const neg = raw.startsWith("-");
    const body = neg ? raw.slice(1) : raw;
    const colon = body.indexOf(":");
    if (colon > 0) {
      const key = body.slice(0, colon).toLowerCase();
      const rawVal = body.slice(colon + 1);
      const val = rawVal.replace(/^"/, "").replace(/"$/, "").replace(/\\"/g, '"');
      tokens.push({ raw, neg, key, val, isQualifier: true });
    } else {
      const text = body.replace(/^"/, "").replace(/"$/, "").replace(/\\"/g, '"');
      tokens.push({ raw, neg, key: null, val: text, isQualifier: false });
    }
  }
  return tokens;
}

export function parseFilterQuery(rawQuery) {
  const tokens = tokenizeQuery(rawQuery);
  const qualifiers = [];
  const terms = [];
  for (const t of tokens) {
    if (t.isQualifier) {
      qualifiers.push({ neg: t.neg, key: t.key, val: t.val, lower: t.val.toLowerCase() });
    } else if (t.val) {
      terms.push({
        neg: t.neg,
        raw: t.val,
        lower: t.val.toLowerCase(),
        caseSensitive: /[A-Z]/.test(t.val),
      });
    }
  }
  return { qualifiers, terms };
}

function matchUser(actual, wanted, viewer) {
  if (!wanted) return true;
  const target = wanted === "@me" ? (viewer || "").toLowerCase() : wanted.toLowerCase();
  if (!target) return true;
  return String(actual || "").toLowerCase() === target;
}

function matchUserList(list, wanted, viewer) {
  if (!wanted) return true;
  const target = wanted === "@me" ? (viewer || "").toLowerCase() : wanted.toLowerCase();
  if (!target) return true;
  return (list ?? []).some((u) => String(u || "").toLowerCase() === target);
}

// Instant client-side filter over locally loaded PRs/issues while typing or while GitHub responds.
export function matchesLocal(item, tab, parsed, opts = {}) {
  const viewer = (opts.viewer ?? "").toLowerCase();
  const st = String(item.state || "OPEN").toUpperCase();

  // Default to open unless overridden by an explicit is:/state: qualifier.
  const explicitState = parsed.qualifiers.some(
    (q) => (q.key === "is" && ["open", "closed", "merged", "unmerged", "all"].includes(q.lower)) || q.key === "state",
  );
  if (!explicitState && st !== "OPEN") return false;

  // Qualifiers
  for (const q of parsed.qualifiers) {
    if (!q.val) continue;
    let ok = true;
    const v = q.lower;
    if (q.key === "is" || q.key === "state") {
      if (v === "all") ok = true;
      else if (v === "open") ok = st === "OPEN";
      else if (v === "closed") ok = st === "CLOSED" || st === "MERGED";
      else if (v === "merged") ok = st === "MERGED";
      else if (v === "unmerged") ok = st !== "MERGED";
      else if (v === "draft") ok = Boolean(item.draft);
      else if (v === "pr") ok = (item.kind ?? (tab === "prs" ? "pr" : "issue")) === "pr";
      else if (v === "issue") ok = (item.kind ?? (tab === "prs" ? "pr" : "issue")) === "issue";
    } else if (q.key === "draft") {
      if (v === "true") ok = Boolean(item.draft);
      else if (v === "false") ok = !item.draft;
    } else if (q.key === "author") {
      ok = matchUser(item.author, v, viewer);
    } else if (q.key === "assignee") {
      ok = Array.isArray(item.assignees) ? matchUserList(item.assignees, v, viewer) : true;
    } else if (q.key === "review-requested") {
      ok = Array.isArray(item.reviewRequests) ? matchUserList(item.reviewRequests, v, viewer) : true;
    } else if (q.key === "label") {
      ok = (item.labels ?? []).some((l) => String(l.name || "").toLowerCase().includes(v));
    } else if (q.key === "review") {
      const rev = String(item.review || "").toLowerCase();
      if (v === "approved") ok = rev === "approved";
      else if (v === "changes_requested") ok = rev === "changes_requested";
      else if (v === "required") ok = rev === "review_required";
      else if (v === "none") ok = !rev || rev === "review_required";
    } else if (q.key === "base") {
      ok = String(item.base || "").toLowerCase().includes(v);
    } else if (q.key === "head") {
      ok = String(item.branch || "").toLowerCase().includes(v);
    } else if (q.key === "status") {
      if (v === "success") ok = item.ci === "pass";
      else if (v === "failure") ok = item.ci === "fail";
      else if (v === "pending") ok = item.ci === "pending";
    } else if (q.key === "no") {
      if (v === "label") ok = (item.labels ?? []).length === 0;
      else if (v === "assignee") ok = !Array.isArray(item.assignees) || item.assignees.length === 0;
    } else if (q.key === "linked") {
      if (v === "pr" && Array.isArray(item.linkedPrs)) ok = item.linkedPrs.length > 0;
      else continue;
    } else {
      // Remote-only qualifiers (mentions, involves, commenter, milestone, in, sort, linked):
      // stay optimistic locally until GitHub answers.
      continue;
    }
    if (q.neg ? ok : !ok) return false;
  }

  // Free-text terms (case-smart: uppercase matches case-sensitively, lowercase matches case-insensitively)
  if (parsed.terms.length > 0) {
    const labelText = (item.labels ?? []).map((l) => l.name).join(" ");
    const hayRaw = `#${item.number} ${item.number} ${item.title ?? ""} ${item.author ?? ""} ${item.branch ?? ""} ${item.base ?? ""} ${labelText}`;
    const hayLower = hayRaw.toLowerCase();
    for (const term of parsed.terms) {
      const clean = term.raw.startsWith("#") ? term.raw.slice(1) : term.raw;
      const hit = term.caseSensitive
        ? hayRaw.includes(term.raw) || hayRaw.includes(clean)
        : hayLower.includes(term.lower) || hayLower.includes(clean.toLowerCase());
      if (term.neg ? hit : !hit) return false;
    }
  }

  return true;
}

// Finds the active filter token at the cursor (handling quoted values like label:"não mergear").
export function activeTokenAt(text, cursorPos) {
  const str = String(text ?? "");
  const pos = Math.max(0, Math.min(str.length, Number.isFinite(cursorPos) ? cursorPos : str.length));
  let start = 0;
  let inQuote = false;
  for (let i = 0; i < pos; i++) {
    const ch = str[i];
    if (ch === '"' && str[i - 1] !== "\\") inQuote = !inQuote;
    else if (!inQuote && /\s/.test(ch)) start = i + 1;
  }
  let end = pos;
  if (inQuote) {
    while (end < str.length && str[end] !== '"') end++;
    if (end < str.length && str[end] === '"') end++;
  } else {
    while (end < str.length && !/\s/.test(str[end])) {
      if (str[end] === '"') {
        end++;
        while (end < str.length && str[end] !== '"') end++;
        if (end < str.length) end++;
      } else {
        end++;
      }
    }
  }
  return { start, end, token: str.slice(start, pos), fullToken: str.slice(start, end) };
}

// True when the user is actively typing a qualifier (`label:…`, `-author…`) so suggestions
// should open automatically without popping up on plain text search or empty focus.
export function shouldAutoSuggest(text, cursorPos) {
  const tok = activeTokenAt(text, cursorPos);
  const raw = tok.token;
  if (!raw) return false;
  if (raw.includes(":")) return true;
  if (raw.startsWith("-") && raw.length >= 2) return true;
  return false;
}

// Returns context-aware auto-suggest entries for the cursor position.
export function getSuggestions(text, cursorPos, tab, meta, force = false) {
  const tok = activeTokenAt(text, cursorPos);
  if (!force && !shouldAutoSuggest(text, cursorPos)) {
    return { tok, kind: "none", items: [] };
  }

  const raw = tok.token;
  const neg = raw.startsWith("-") ? "-" : "";
  const body = neg ? raw.slice(1) : raw;
  const colon = body.indexOf(":");

  const isPr = tab === "prs";
  const qualifiers = isPr ? [...COMMON_QUALIFIERS, ...PR_QUALIFIERS] : COMMON_QUALIFIERS;

  // Case 1: typing a qualifier key (only when forced via Tab/button, or after `-`)
  if (colon === -1) {
    const q = body.toLowerCase();
    const matches = qualifiers.filter((item) => !q || item.key.startsWith(q) || item.key.includes(q));
    matches.sort((a, b) => (a.key.startsWith(q) ? 0 : 1) - (b.key.startsWith(q) ? 0 : 1));
    return {
      tok,
      kind: "key",
      items: matches.slice(0, 8).map((item) => ({
        insert: `${neg}${item.key}:`,
        label: `${neg}${item.key}:`,
        desc: item.desc,
        complete: false,
        color: null,
        exact: false,
      })),
    };
  }

  // Case 2: typing a qualifier value (<key>:<val>)
  const key = body.slice(0, colon).toLowerCase();
  const rawVal = body.slice(colon + 1);
  const unquoted = rawVal.replace(/^"/, "").replace(/"$/, "").toLowerCase();

  let candidates = [];
  if (key === "is") {
    candidates = isPr
      ? [
          { val: "open", desc: "Open pull requests" },
          { val: "closed", desc: "Closed or merged PRs" },
          { val: "merged", desc: "Merged pull requests" },
          { val: "all", desc: "Open, closed, and merged PRs" },
          { val: "unmerged", desc: "Unmerged pull requests" },
          { val: "draft", desc: "Draft pull requests" },
          { val: "locked", desc: "Locked conversation" },
          { val: "unlocked", desc: "Unlocked conversation" },
        ]
      : [
          { val: "open", desc: "Open issues" },
          { val: "closed", desc: "Closed issues" },
          { val: "all", desc: "Open and closed issues" },
          { val: "locked", desc: "Locked conversation" },
          { val: "unlocked", desc: "Unlocked conversation" },
        ];
  } else if (STATIC_VALUES[key]) {
    candidates = STATIC_VALUES[key];
  } else if (USER_KEYS.has(key)) {
    const viewer = meta?.viewer || "";
    const users = meta?.users ?? [];
    candidates = [
      { val: "@me", desc: viewer ? `${viewer} (you)` : "Current user" },
      ...users.map((u) => ({ val: u.login, desc: u.name && u.name !== u.login ? u.name : "" })),
    ];
  } else if (key === "label") {
    candidates = (meta?.labels ?? []).map((l) => ({
      val: l.name,
      desc: "",
      color: l.color && /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : null,
    }));
  } else if (key === "milestone") {
    candidates = (meta?.milestones ?? []).map((m) => ({ val: m.title, desc: "Milestone" }));
  } else if (key === "base" || key === "head") {
    candidates = (meta?.branches ?? []).map((b) => ({ val: b, desc: "Branch" }));
  }

  const exactMatch = unquoted ? candidates.find((c) => c.val.toLowerCase() === unquoted) : null;
  let filtered = candidates.filter((c) => {
    if (!unquoted) return true;
    return c.val.toLowerCase().includes(unquoted) || (c.desc && c.desc.toLowerCase().includes(unquoted));
  });

  if (exactMatch && (key === "is" || STATIC_VALUES[key])) {
    filtered = [
      ...candidates.filter((c) => c.val.toLowerCase() !== unquoted),
      exactMatch,
    ];
  } else {
    filtered.sort((a, b) => {
      const ae = a.val.toLowerCase() === unquoted ? 0 : a.val.toLowerCase().startsWith(unquoted) ? 1 : 2;
      const be = b.val.toLowerCase() === unquoted ? 0 : b.val.toLowerCase().startsWith(unquoted) ? 1 : 2;
      return ae - be;
    });
  }

  return {
    tok,
    kind: "value",
    items: filtered.slice(0, 8).map((c) => {
      const formatted = quoteIfNeeded(c.val);
      return {
        insert: `${neg}${key}:${formatted} `,
        label: `${neg}${key}:${formatted}`,
        desc: c.desc || "",
        complete: true,
        color: c.color ?? null,
        exact: c.val.toLowerCase() === unquoted || formatted.toLowerCase() === rawVal.toLowerCase(),
      };
    }),
  };
}

export function applySuggestion(text, tok, item) {
  const before = text.slice(0, tok.start);
  let after = text.slice(tok.end);
  if (item.complete && after.startsWith(" ")) after = after.slice(1);
  const next = `${before}${item.insert}${after}`;
  const cursor = before.length + item.insert.length;
  return { text: next, cursor };
}
