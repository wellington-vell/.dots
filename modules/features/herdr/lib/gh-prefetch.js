// Shared GitHub issue & PR prefetch store (in-memory across mods in the same Herdr VM).
// Hovering a row in github-panel (or a linked issue/PR in github-view) warms the exact
// REST + GraphQL bundle that github-view renders, deduplicating in-flight fetches so
// opening an item is instant or awaits the already-running request.
import { checking } from "herdr";
import { execGh } from "./gh-client.js";

export const PREFETCH_TTL_MS = 45_000;
export const REOPEN_FRESH_MS = 10_000;
const TOKEN_TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 30;
const MAX_PREFETCH_INFLIGHT = 2;

const COMMON_TIMELINE_TYPES = `
  CROSS_REFERENCED_EVENT, REFERENCED_EVENT,
  ASSIGNED_EVENT, UNASSIGNED_EVENT,
  LABELED_EVENT, UNLABELED_EVENT,
  CLOSED_EVENT, REOPENED_EVENT,
  RENAMED_TITLE_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT,
  LOCKED_EVENT, UNLOCKED_EVENT
`;

const COMMON_TIMELINE_FIELDS = `
  __typename
  ... on CrossReferencedEvent {
    id
    createdAt
    willCloseTarget
    actor { login avatarUrl }
    source {
      __typename
      ... on PullRequest { number title state isDraft url repository { nameWithOwner } }
      ... on Issue { number title state url repository { nameWithOwner } }
    }
  }
  ... on ReferencedEvent {
    id
    createdAt
    actor { login avatarUrl }
    commit { oid abbreviatedOid messageHeadline messageBody commitUrl }
    commitRepository { nameWithOwner }
  }
  ... on AssignedEvent {
    id
    createdAt
    actor { login avatarUrl }
    assignee { __typename ... on User { login avatarUrl } }
  }
  ... on UnassignedEvent {
    id
    createdAt
    actor { login avatarUrl }
    assignee { __typename ... on User { login avatarUrl } }
  }
  ... on LabeledEvent {
    id
    createdAt
    actor { login avatarUrl }
    label { name color }
  }
  ... on UnlabeledEvent {
    id
    createdAt
    actor { login avatarUrl }
    label { name color }
  }
  ... on ClosedEvent {
    id
    createdAt
    stateReason
    actor { login avatarUrl }
  }
  ... on ReopenedEvent {
    id
    createdAt
    actor { login avatarUrl }
  }
  ... on RenamedTitleEvent {
    id
    createdAt
    previousTitle
    currentTitle
    actor { login avatarUrl }
  }
  ... on MilestonedEvent {
    id
    createdAt
    milestoneTitle
    actor { login avatarUrl }
  }
  ... on DemilestonedEvent {
    id
    createdAt
    milestoneTitle
    actor { login avatarUrl }
  }
  ... on LockedEvent {
    id
    createdAt
    lockReason
    actor { login avatarUrl }
  }
  ... on UnlockedEvent {
    id
    createdAt
    actor { login avatarUrl }
  }
`;

const PROJECT_ITEMS_FRAGMENT = `
  projectItems(first: 10) {
    nodes {
      id
      project {
        id
        title
        url
        fields(first: 25) {
          nodes {
            __typename
            ... on ProjectV2SingleSelectField {
              id
              name
              options { id name color }
            }
            ... on ProjectV2Field {
              id
              name
              dataType
            }
            ... on ProjectV2IterationField {
              id
              name
            }
          }
        }
      }
      fieldValues(first: 25) {
        nodes {
          __typename
          ... on ProjectV2ItemFieldSingleSelectValue {
            name
            color
            optionId
            field { ... on ProjectV2SingleSelectField { id name } }
          }
          ... on ProjectV2ItemFieldDateValue {
            date
            field { ... on ProjectV2Field { id name } }
          }
          ... on ProjectV2ItemFieldTextValue {
            text
            field { ... on ProjectV2Field { id name } }
          }
          ... on ProjectV2ItemFieldNumberValue {
            number
            field { ... on ProjectV2Field { id name } }
          }
          ... on ProjectV2ItemFieldIterationValue {
            title
            startDate
            duration
            field { ... on ProjectV2IterationField { id name } }
          }
        }
      }
    }
  }
`;

export const PR_DETAILS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    deleteBranchOnMerge
    viewerPermission
    pullRequest(number:$num) {
      id
      locked
      activeLockReason
      viewerSubscription
      viewerCanSubscribe
      mergeable
      mergeStateStatus
      canBeRebased
      viewerCanUpdateBranch
      baseRef { target { oid } }
      headRef { id name }
      headRefOid
      isCrossRepository
      merged
      mergedAt
      mergedBy { login avatarUrl }
      assignees(first: 20) {
        nodes { login avatarUrl }
      }
      reviewRequests(first: 20) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login avatarUrl }
            ... on Team { name slug avatarUrl }
            ... on Bot { login avatarUrl }
          }
        }
      }
      latestReviews(first: 30) {
        nodes {
          state
          author { login avatarUrl }
        }
      }
      suggestedReviewers {
        isAuthor
        isCommenter
        reviewer { login avatarUrl }
      }
      milestone {
        id
        number
        title
        url
        state
        progressPercentage
        openIssueCount
        closedIssueCount
      }
      ${PROJECT_ITEMS_FRAGMENT}
      closingIssuesReferences(first: 20) {
        nodes {
          id
          number
          title
          state
          url
          repository { nameWithOwner }
        }
      }
      participants(first: 30) {
        totalCount
        nodes { login avatarUrl }
      }
      commits(first: 100) {
        totalCount
        nodes {
          commit {
            oid
            abbreviatedOid
            messageHeadline
            messageBody
            committedDate
            commitUrl
            statusCheckRollup { state }
            authors(first: 5) {
              nodes {
                name
                email
                user { login avatarUrl }
                avatarUrl
              }
            }
          }
        }
      }
      reviewThreads(first:100) {
        nodes {
          id isResolved isOutdated startLine line
          resolvedBy { login }
          comments(first:1) { nodes { databaseId } }
        }
      }
      stackEntry { position }
      stack {
        id
        number
        size
        baseRefName
        entries(first: 50) {
          nodes {
            position
            pullRequest {
              number
              title
              state
              isDraft
              headRefName
              baseRefName
              mergeable
              mergeStateStatus
              reviewDecision
              url
              commits(last: 1) {
                nodes {
                  commit {
                    statusCheckRollup { state }
                  }
                }
              }
            }
          }
        }
      }
      timelineItems(first: 100, itemTypes: [
        ADDED_TO_STACK_EVENT, REMOVED_FROM_STACK_EVENT,
        READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, MERGED_EVENT,
        HEAD_REF_DELETED_EVENT, HEAD_REF_RESTORED_EVENT,
        REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT,
        ${COMMON_TIMELINE_TYPES}
      ]) {
        nodes {
          ${COMMON_TIMELINE_FIELDS}
          ... on AddedToStackEvent {
            id
            createdAt
            stackNumber
            actor { login avatarUrl }
          }
          ... on RemovedFromStackEvent {
            id
            createdAt
            stackNumber
            actor { login avatarUrl }
          }
          ... on ReadyForReviewEvent {
            id
            createdAt
            actor { login avatarUrl }
          }
          ... on ConvertToDraftEvent {
            id
            createdAt
            actor { login avatarUrl }
          }
          ... on MergedEvent {
            id
            createdAt
            mergeRefName
            commit { oid abbreviatedOid commitUrl }
            actor { login avatarUrl }
          }
          ... on HeadRefDeletedEvent {
            id
            createdAt
            headRefName
            actor { login avatarUrl }
          }
          ... on HeadRefRestoredEvent {
            id
            createdAt
            actor { login avatarUrl }
          }
          ... on ReviewRequestedEvent {
            id
            createdAt
            actor { login avatarUrl }
            requestedReviewer { __typename ... on User { login } ... on Team { name slug } }
          }
          ... on ReviewRequestRemovedEvent {
            id
            createdAt
            actor { login avatarUrl }
            requestedReviewer { __typename ... on User { login } ... on Team { name slug } }
          }
        }
      }
    }
  }
}`;

export const ISSUE_DETAILS_QUERY = `query($owner:String!, $name:String!, $num:Int!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    id
    viewerPermission
    issue(number:$num) {
      id
      locked
      activeLockReason
      viewerSubscription
      viewerCanSubscribe
      parent {
        id
        number
        title
        state
        url
        repository { nameWithOwner }
      }
      subIssuesSummary {
        total
        completed
        percentCompleted
      }
      subIssues(first: 50) {
        nodes {
          id
          number
          title
          state
          url
          issueType { name color }
          assignees(first: 3) { nodes { login avatarUrl } }
          repository { nameWithOwner }
        }
      }
      assignees(first: 20) {
        nodes { login avatarUrl }
      }
      milestone {
        id
        number
        title
        url
        state
        progressPercentage
        openIssueCount
        closedIssueCount
      }
      issueType {
        id
        name
        color
        description
      }
      issueFieldValues(first: 25) {
        nodes {
          __typename
          ... on IssueFieldSingleSelectValue {
            id
            optionId
            name
            color
            field { ... on IssueFieldSingleSelect { id name options { id name color } } }
          }
          ... on IssueFieldDateValue {
            id
            value
            field { ... on IssueFieldDate { id name } }
          }
          ... on IssueFieldTextValue {
            id
            value
            field { ... on IssueFieldText { id name } }
          }
          ... on IssueFieldNumberValue {
            id
            value
            field { ... on IssueFieldNumber { id name } }
          }
        }
      }
      ${PROJECT_ITEMS_FRAGMENT}
      closedByPullRequestsReferences(first: 20) {
        nodes {
          id
          number
          title
          state
          isDraft
          url
          repository { nameWithOwner }
        }
      }
      linkedBranches(first: 10) {
        nodes {
          ref { name }
        }
      }
      participants(first: 30) {
        totalCount
        nodes { login avatarUrl }
      }
      timelineItems(first: 100, itemTypes: [${COMMON_TIMELINE_TYPES}]) {
        nodes {
          ${COMMON_TIMELINE_FIELDS}
        }
      }
    }
  }
}`;

const store = globalThis[Symbol.for("herdr.ghPrefetch.v1")] ??= {
  entries: new Map(),
  prefetchInflight: 0,
  token: "",
  tokenAt: 0,
};

export function ghPrefetchKey(repoName, kind, number) {
  const slug = String(repoName || "").trim().toLowerCase();
  const num = Number(number);
  if (!slug || !slug.includes("/") || !Number.isFinite(num) || num <= 0) return "";
  return `${slug}:${kind === "pr" ? "pr" : "issue"}:${num}`;
}

function touchLru(key, entry) {
  store.entries.delete(key);
  store.entries.set(key, entry);
  while (store.entries.size > MAX_ENTRIES) {
    const oldest = store.entries.keys().next().value;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
  }
}

async function getToken(gh) {
  const now = Date.now();
  if (store.token && now - store.tokenAt < TOKEN_TTL_MS) {
    return { code: 0, stdout: store.token, stderr: "" };
  }
  const r = await gh(["auth", "token"]).catch(() => null);
  if (r?.code === 0 && r.stdout?.trim()) {
    store.token = r.stdout.trim();
    store.tokenAt = Date.now();
  }
  return r;
}

export async function fetchGhItemBundle({ repoName, number, kind, repo }) {
  const [owner, name] = String(repoName || "").split("/");
  const isPr = kind === "pr";
  const gh = (args) => execGh(args, { cwd: repo, timeout: 30_000 });
  const [tokenRes, issueRes, commentsRes, prRes, reviewsRes, reviewCommentsRes, detailsRes] = await Promise.all([
    getToken(gh),
    gh(["api", `repos/${owner}/${name}/issues/${number}`, "-H", "Accept: application/vnd.github.full+json"]),
    gh(["api", "--paginate", "--slurp", `repos/${owner}/${name}/issues/${number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null),
    isPr
      ? gh(["pr", "view", String(number), "--repo", repoName, "--json",
          "state,isDraft,headRefName,baseRefName,additions,deletions,changedFiles,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,files,commits,mergedAt,mergedBy"]).catch(() => null)
      : Promise.resolve(null),
    isPr
      ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${name}/pulls/${number}/reviews?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
      : Promise.resolve(null),
    isPr
      ? gh(["api", "--paginate", "--slurp", `repos/${owner}/${name}/pulls/${number}/comments?per_page=100`, "-H", "Accept: application/vnd.github.full+json"]).catch(() => null)
      : Promise.resolve(null),
    isPr
      ? gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `num=${number}`, "-f", `query=${PR_DETAILS_QUERY}`]).catch(() => null)
      : gh(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `num=${number}`, "-f", `query=${ISSUE_DETAILS_QUERY}`]).catch(() => null),
  ]);
  return { tokenRes, issueRes, commentsRes, prRes, reviewsRes, reviewCommentsRes, detailsRes };
}

export function getFreshPrefetch(repoName, kind, number, maxAgeMs = PREFETCH_TTL_MS) {
  const key = ghPrefetchKey(repoName, kind, number);
  if (!key) return null;
  const entry = store.entries.get(key);
  if (!entry || !entry.data || entry.promise) return null;
  if (Date.now() - entry.at > maxAgeMs) return null;
  return entry;
}

export function prefetchGhItem(item) {
  if (checking()) return null;
  const key = ghPrefetchKey(item?.repoName, item?.kind, item?.number);
  if (!key) return null;
  const now = Date.now();
  const existing = store.entries.get(key);
  if (existing?.promise) return existing.promise;
  if (existing?.data && now - existing.at < PREFETCH_TTL_MS) return null;
  if (store.prefetchInflight >= MAX_PREFETCH_INFLIGHT) return null;

  store.prefetchInflight++;
  const entry = { at: now, promise: null, data: null, prefetched: true };
  const promise = fetchGhItemBundle(item)
    .then((bundle) => {
      if (bundle?.issueRes?.code === 0) {
        entry.data = bundle;
        entry.at = Date.now();
      } else if (store.entries.get(key) === entry) {
        store.entries.delete(key);
      }
      return bundle;
    })
    .catch(() => {
      if (store.entries.get(key) === entry) store.entries.delete(key);
      return null;
    })
    .finally(() => {
      entry.promise = null;
      store.prefetchInflight = Math.max(0, store.prefetchInflight - 1);
    });
  entry.promise = promise;
  touchLru(key, entry);
  return promise;
}

export async function fetchOrReuseGhItem(item, opts = {}) {
  const key = ghPrefetchKey(item?.repoName, item?.kind, item?.number);
  const force = Boolean(opts.force);
  const maxAgeMs = Number.isFinite(Number(opts.maxAgeMs)) ? Number(opts.maxAgeMs) : PREFETCH_TTL_MS;

  if (!force && key) {
    const existing = store.entries.get(key);
    if (existing?.promise) {
      const res = await existing.promise;
      if (res?.issueRes?.code === 0) return res;
    } else if (existing?.data && Date.now() - existing.at <= maxAgeMs) {
      return existing.data;
    }
  }

  const entry = { at: Date.now(), promise: null, data: null, prefetched: false };
  const promise = fetchGhItemBundle(item)
    .then((bundle) => {
      if (bundle?.issueRes?.code === 0) {
        entry.data = bundle;
        entry.at = Date.now();
      } else if (key && store.entries.get(key) === entry) {
        store.entries.delete(key);
      }
      return bundle;
    })
    .finally(() => {
      entry.promise = null;
    });
  entry.promise = promise;
  if (key) touchLru(key, entry);
  return promise;
}

export function invalidateGhPrefetch(repoName, kind, number) {
  const key = ghPrefetchKey(repoName, kind, number);
  if (key) store.entries.delete(key);
}

export function clearGhPrefetchCache() {
  store.entries.clear();
  store.prefetchInflight = 0;
  store.token = "";
  store.tokenAt = 0;
}
