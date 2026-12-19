// GitHub-style query parsing, auto-suggest engine, and GraphQL queries for cc-github.

export const DEFAULT_QUERY = "is:open";

export const GH_META_QUERY = `query($owner:String!, $name:String!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    labels(first:100, orderBy:{field:NAME, direction:ASC}) { nodes { name color } }
    assignableUsers(first:100) { nodes { login name } }
    milestones(first:30, states:OPEN) { nodes { title } }
    refs(refPrefix:"refs/heads/", first:30) { nodes { name } }
  }
}`;

export const GH_PR_PAGE_QUERY = `query($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, after:$after, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state isDraft headRefName baseRefName additions deletions updatedAt reviewDecision
        author { login }
        labels(first:10) { nodes { name color } }
        commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:50) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl }
          ... on StatusContext { context state targetUrl }
        } } } } } }
      }
    }
  }
}`;

export const GH_ISSUE_PAGE_QUERY = `query($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    issues(states:OPEN, first:$first, after:$after, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state updatedAt
        author { login }
        labels(first:10) { nodes { name color } }
        comments { totalCount }
      }
    }
  }
}`;

export const GH_SEARCH_QUERY = `query($q:String!, $first:Int!, $after:String) {
  search(query:$q, type:ISSUE, first:$first, after:$after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest {
        number title url state isDraft headRefName baseRefName additions deletions updatedAt reviewDecision
        author { login }
        labels(first:10) { nodes { name color } }
        commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:50) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl }
          ... on StatusContext { context state targetUrl }
        } } } } } }
      }
      ... on Issue {
        number title url state updatedAt
        author { login }
        labels(first:10) { nodes { name color } }
        comments { totalCount }
      }
    }
  }
}`;

const COMMON_QUALIFIERS = [
  { key: "is", desc: "open, closed, draft, merged" },
  { key: "author", desc: "Filter by author" },
  { key: "assignee", desc: "Filter by assignee" },
  { key: "label", desc: "Filter by label" },
  { key: "mentions", desc: "Mentions a user" },
  { key: "involves", desc: "Author, assignee, commenter or mentioned" },
  { key: "commenter", desc: "Commented by user" },
  { key: "milestone", desc: "Filter by milestone" },
  { key: "no", desc: "Missing label, assignee or milestone" },
  { key: "sort", desc: "Order results" },
  { key: "in", desc: "Search in title, body or comments" },
  { key: "linked", desc: "Has linked PR or issue" },
];

const PR_QUALIFIERS = [
  { key: "draft", desc: "true or false" },
  { key: "review", desc: "none, required, approved, changes_requested" },
  { key: "reviewed-by", desc: "Reviewed by user" },
  { key: "review-requested", desc: "Review requested from user" },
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
    { val: "created-desc", desc: "Newest first" },
    { val: "created-asc", desc: "Oldest first" },
    { val: "updated-desc", desc: "Recently updated" },
    { val: "updated-asc", desc: "Least recently updated" },
    { val: "comments-desc", desc: "Most commented" },
    { val: "comments-asc", desc: "Least commented" },
    { val: "reactions-desc", desc: "Most reactions" },
  ],
};

function quoteIfNeeded(s) {
  const text = String(s ?? "");
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

export function normalizeQuery(q) {
  return String(q ?? "").trim().replace(/\s+/g, " ");
}

export function isDefaultOpenQuery(q) {
  const n = normalizeQuery(q).toLowerCase();
  return n === "is:open" || n === "state:open";
}

export function buildSearchQuery(repoSlug, tab, rawQuery) {
  const q = normalizeQuery(rawQuery);
  const parts = [`repo:${repoSlug}`];
  // Respect explicit is:pr / is:issue / type:pr / type:issue if the user wrote one; otherwise scope to active tab.
  if (!/(?:^|\s)-?(?:is|type):(?:pr|issue)\b/i.test(q)) {
    parts.push(tab === "prs" ? "is:pr" : "is:issue");
  }
  if (q) {
    // Allow `#123` shorthand just like GitHub's search box.
    parts.push(q.replace(/(^|\s)#(\d+)(?=\s|$)/g, "$1$2"));
  }
  return parts.join(" ");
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

// Returns context-aware auto-suggest entries for the cursor position.
export function getSuggestions(text, cursorPos, tab, meta) {
  const tok = activeTokenAt(text, cursorPos);
  const raw = tok.token;
  const neg = raw.startsWith("-") ? "-" : "";
  const body = neg ? raw.slice(1) : raw;
  const colon = body.indexOf(":");

  const isPr = tab === "prs";
  const qualifiers = isPr ? [...COMMON_QUALIFIERS, ...PR_QUALIFIERS] : COMMON_QUALIFIERS;

  // Case 1: typing a qualifier key (or at empty token / after space)
  if (colon === -1) {
    const q = body.toLowerCase();
    const matches = qualifiers.filter((item) => !q || item.key.startsWith(q) || item.key.includes(q));
    return {
      tok,
      kind: "key",
      items: matches.slice(0, 8).map((item) => ({
        insert: `${neg}${item.key}:`,
        label: `${neg}${item.key}:`,
        desc: item.desc,
        complete: false,
        color: null,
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
          { val: "unmerged", desc: "Unmerged pull requests" },
          { val: "draft", desc: "Draft pull requests" },
          { val: "locked", desc: "Locked conversation" },
          { val: "unlocked", desc: "Unlocked conversation" },
        ]
      : [
          { val: "open", desc: "Open issues" },
          { val: "closed", desc: "Closed issues" },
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
  // If the token is already an exact static enum (like default `is:open`), show its sibling values too
  // so clicking into `is:open` lets you switch to `is:closed`/`is:merged`/`is:draft` in one click.
  if (exactMatch && (key === "is" || STATIC_VALUES[key])) {
    filtered = [
      ...candidates.filter((c) => c.val.toLowerCase() !== unquoted),
      exactMatch,
    ];
  } else {
    // Sort prefix matches before substring matches.
    filtered.sort((a, b) => {
      const ap = a.val.toLowerCase().startsWith(unquoted) ? 0 : 1;
      const bp = b.val.toLowerCase().startsWith(unquoted) ? 0 : 1;
      return ap - bp;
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
