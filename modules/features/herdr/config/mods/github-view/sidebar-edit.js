// Part of the viewer (main.js): changing labels, people, projects, fields and sub-issues. Each change shows at
// once, is sent, and is taken back when GitHub refuses it (sendEdit).

import { setShared } from "herdr";
import { invalidateGhPrefetch } from "./lib/gh-prefetch.js";
import { execGh } from "./lib/gh-client.js";
import { formatIsoDate } from "./format.js";

const ghRepoOptsCache = globalThis[Symbol.for("herdr.ghRepoOpts.v1")] ??= new Map();

const UPDATE_SUBSCRIPTION_MUTATION = `mutation($id:ID!, $state:SubscriptionState!) {
  updateSubscription(input:{ subscribableId:$id, state:$state }) {
    subscribable { viewerSubscription }
  }
}`;

const REPO_OPTIONS_QUERY = `query($owner:String!, $name:String!) {
  repository(owner:$owner, name:$name) {
    labels(first: 100, orderBy: { field: NAME, direction: ASC }) {
      nodes { id name color description }
    }
    assignableUsers(first: 100) {
      nodes { id login name avatarUrl }
    }
    milestones(first: 50, states: [OPEN], orderBy: { field: DUE_DATE, direction: ASC }) {
      nodes { id number title url state progressPercentage openIssueCount closedIssueCount }
    }
    issueTypes(first: 25) {
      nodes { id name color description isEnabled }
    }
    projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id title url closed }
    }
    owner {
      ... on Organization {
        projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes { id title url closed }
        }
        issueFields(first: 25) {
          nodes {
            __typename
            ... on IssueFieldSingleSelect { id name options { id name color } }
            ... on IssueFieldDate { id name }
            ... on IssueFieldText { id name }
            ... on IssueFieldNumber { id name }
          }
        }
      }
    }
    issues(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id number title state url repository { nameWithOwner } }
    }
    pullRequests(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { id number title state isDraft url repository { nameWithOwner } }
    }
  }
}`;

const ADD_PROJECT_ITEM_MUTATION = `mutation($projectId:ID!, $contentId:ID!) {
  addProjectV2ItemById(input:{ projectId:$projectId, contentId:$contentId }) {
    item { id }
  }
}`;

const DELETE_PROJECT_ITEM_MUTATION = `mutation($projectId:ID!, $itemId:ID!) {
  deleteProjectV2Item(input:{ projectId:$projectId, itemId:$itemId }) {
    deletedItemId
  }
}`;

const ADD_CLOSE_ISSUE_REF_MUTATION = `mutation($issueId:ID!, $prId:ID!) {
  addCloseIssueReferences(input:{ issueId:$issueId, pullRequestIds:[$prId] }) {
    issue { id }
  }
}`;

const REMOVE_CLOSE_ISSUE_REF_MUTATION = `mutation($issueId:ID!, $prId:ID!) {
  removeCloseIssueReferences(input:{ issueId:$issueId, pullRequestIds:[$prId] }) {
    issue { id }
  }
}`;

const LOCK_LOCKABLE_MUTATION = `mutation($id:ID!, $reason:LockReason) {
  lockLockable(input:{ lockableId:$id, lockReason:$reason }) {
    lockedRecord { locked activeLockReason }
  }
}`;

const UNLOCK_LOCKABLE_MUTATION = `mutation($id:ID!) {
  unlockLockable(input:{ lockableId:$id }) {
    unlockedRecord { locked }
  }
}`;

const UPDATE_ISSUE_TYPE_MUTATION = `mutation($issueId:ID!, $issueTypeId:ID) {
  updateIssueIssueType(input:{ issueId:$issueId, issueTypeId:$issueTypeId }) {
    issue { issueType { id name color description } }
  }
}`;

const SET_ISSUE_FIELD_VALUE_MUTATION = `mutation($issueId:ID!, $issueFields:[IssueFieldCreateOrUpdateInput!]!) {
  setIssueFieldValue(input:{ issueId:$issueId, issueFields:$issueFields }) {
    issue { id }
  }
}`;

const UPDATE_PROJECT_FIELD_MUTATION = `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $value:ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(input:{ projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:$value }) {
    projectV2Item { id }
  }
}`;

const CLEAR_PROJECT_FIELD_MUTATION = `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!) {
  clearProjectV2ItemFieldValue(input:{ projectId:$projectId, itemId:$itemId, fieldId:$fieldId }) {
    projectV2Item { id }
  }
}`;

const CREATE_SUB_ISSUE_MUTATION = `mutation($input:CreateIssueInput!) {
  createIssue(input:$input) {
    issue {
      id
      number
      title
      state
      url
      issueType { name color }
      repository { nameWithOwner }
    }
  }
}`;

const ADD_SUB_ISSUE_MUTATION = `mutation($issueId:ID!, $subIssueId:ID!) {
  addSubIssue(input:{ issueId:$issueId, subIssueId:$subIssueId }) {
    subIssue {
      id
      number
      title
      state
      url
      issueType { name color }
      repository { nameWithOwner }
    }
  }
}`;

const REMOVE_SUB_ISSUE_MUTATION = `mutation($issueId:ID!, $subIssueId:ID!) {
  removeSubIssue(input:{ issueId:$issueId, subIssueId:$subIssueId }) {
    subIssue { id }
  }
}`;

export const SidebarEdit = (Base) => class extends Base {
  bumpSidebarTick(cx) {
    setShared("hub.ghView.sidebarTick", Date.now());
    cx?.notify();
  }

  enqueueSidebarAction(fn) {
    if (!this._pendingActions) this._pendingActions = [];
    this._pendingActions.push(fn);
    setShared("hub.ghView.sidebarTick", Date.now());
  }

  drainSidebarActions(cx) {
    if (!this._pendingActions?.length) return;
    const queue = this._pendingActions.splice(0, this._pendingActions.length);
    for (const fn of queue) {
      try { fn(cx); } catch {}
    }
  }

  flashSidebarError(msg, cx) {
    this.taskError = String(msg || "GitHub API error").trim().split("\n")[0].slice(0, 160);
    cx.notify();
    cx.timer.after(4500, (cx2) => {
      if (this.taskError) {
        this.taskError = null;
        cx2.notify();
      }
    });
  }

  ensureRepoOptions(cx, force = false) {
    const slug = this.p?.repoName;
    if (!slug) return;
    if (!force) {
      const cached = ghRepoOptsCache.get(slug);
      if (cached) {
        this.repoOptions = cached;
        return;
      }
    }
    if (this.repoOptionsLoading) return;
    const [owner, repo] = slug.split("/");
    if (!owner || !repo) return;
    this.repoOptionsLoading = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await execGh([
        "api", "graphql",
        "-f", `owner=${owner}`,
        "-f", `name=${repo}`,
        "-f", `query=${REPO_OPTIONS_QUERY}`,
      ], { cwd: "/tmp", timeout: 20_000 });
      if (this.seq !== seq) return;
      this.repoOptionsLoading = false;
      if (res?.stdout) {
        try {
          const r = JSON.parse(res.stdout || "{}")?.data?.repository;
          if (r) {
            const projSeen = new Set();
            const projects = [];
            for (const pNode of [...(r.projectsV2?.nodes ?? []), ...(r.owner?.projectsV2?.nodes ?? [])]) {
              if (!pNode?.id || pNode.closed || projSeen.has(pNode.id)) continue;
              projSeen.add(pNode.id);
              projects.push({ id: pNode.id, title: pNode.title || "Project", url: pNode.url || "" });
            }
            const opts = {
              labels: (r.labels?.nodes ?? []).filter((l) => l?.name).map((l) => ({
                id: l.id || "",
                name: l.name,
                color: l.color || "",
                description: l.description || "",
              })),
              users: (r.assignableUsers?.nodes ?? []).filter((u) => u?.login).map((u) => ({
                id: u.id || "",
                login: u.login,
                name: u.name || "",
                avatarUrl: u.avatarUrl || "",
              })),
              milestones: (r.milestones?.nodes ?? []).filter((m) => m?.title).map((m) => ({
                id: m.id || "",
                number: Number(m.number || 0),
                title: m.title,
                url: m.url || "",
                state: String(m.state || "OPEN").toUpperCase(),
                progress: Number(m.progressPercentage || 0),
                openCount: Number(m.openIssueCount || 0),
                closedCount: Number(m.closedIssueCount || 0),
              })),
              projects,
              issueTypes: (r.issueTypes?.nodes ?? [])
                .filter((t) => t?.id && t?.name && t.isEnabled !== false)
                .map((t) => ({
                  id: t.id,
                  name: t.name,
                  color: String(t.color || "GRAY").toUpperCase(),
                  description: t.description || "",
                })),
              issueFields: (r.owner?.issueFields?.nodes ?? [])
                .map((f) => {
                  if (!f?.id || !f?.name) return null;
                  if (f.__typename === "IssueFieldSingleSelect") {
                    return {
                      id: f.id,
                      name: f.name,
                      kind: "single_select",
                      options: (f.options ?? []).map((o) => ({ id: o.id, name: o.name, color: String(o.color || "GRAY").toUpperCase() })),
                    };
                  }
                  if (f.__typename === "IssueFieldDate") return { id: f.id, name: f.name, kind: "date" };
                  if (f.__typename === "IssueFieldNumber") return { id: f.id, name: f.name, kind: "number" };
                  if (f.__typename === "IssueFieldText") return { id: f.id, name: f.name, kind: "text" };
                  return null;
                })
                .filter(Boolean),
              issues: (r.issues?.nodes ?? []).filter((i) => i?.id && i?.number).map((i) => ({
                id: i.id,
                number: i.number,
                title: i.title || `#${i.number}`,
                state: String(i.state || "OPEN").toUpperCase(),
                url: i.url || "",
                repoName: i.repository?.nameWithOwner || slug,
              })),
              prs: (r.pullRequests?.nodes ?? []).filter((pr) => pr?.id && pr?.number).map((pr) => ({
                id: pr.id,
                number: pr.number,
                title: pr.title || `#${pr.number}`,
                state: String(pr.state || "OPEN").toUpperCase(),
                isDraft: Boolean(pr.isDraft),
                url: pr.url || "",
                repoName: pr.repository?.nameWithOwner || slug,
              })),
            };
            ghRepoOptsCache.set(slug, opts);
            this.repoOptions = opts;
            const userAvatars = opts.users.map((u) => u.avatarUrl).filter(Boolean);
            if (userAvatars.length) {
              this.loadAvatars(userAvatars, seq, cx);
              cx.timer.after(600, () => setShared("hub.ghView.sidebarTick", Date.now()));
            }
          }
        } catch {}
      }
      this.bumpSidebarTick(cx);
    });
  }

  // Sends a sidebar edit that is already on screen, and takes it back with `undo` if GitHub refuses.
  // `body` goes to GraphQL as JSON, for values `gh -f` can't pass; its errors come inside a good answer.
  // `done(answer)` may return false for an answer that is no good either.
  // `also(answer)` lists other items the edit changed, to refresh in the local cache with this one.
  sendEdit(cx, busyKey, { args = ["api", "graphql", "--input", "-"], input, failed, undo, done, also, timeout = 15_000 }) {
    this.pickerBusy.add(busyKey);
    const touch = this.cacheTouch();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await execGh(args, { input, cwd: "/tmp", timeout, write: true });
      let answer = null;
      try { answer = JSON.parse(res?.stdout || "null"); } catch {}
      const refused = answer?.errors?.[0]?.message || "";
      if (res?.code === 0 && !refused) touch(also?.(answer));
      if (this.seq !== seq) return;
      this.pickerBusy.delete(busyKey);
      if (!res || res.code !== 0 || refused || done?.(answer) === false) {
        undo?.();
        this.flashSidebarError(`${failed}: ${refused || res?.stderr || "permission denied"}`, cx);
        setShared("hub.ghView.sidebarTick", Date.now());
        return;
      }
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
      this.bumpSidebarTick(cx);
    });
  }

  setSubIssues(list) {
    this.subIssues = list;
    this.subIssuesSummary = { total: list.length, completed: list.filter((s) => s.state === "CLOSED").length, percentCompleted: 0 };
  }

  createSubIssue(title, body, issueTypeId, cx) {
    const parentId = this.sidebar?.nodeId;
    const repoId = this.repoId;
    const cleanTitle = String(title || "").trim();
    if (!parentId || !repoId || !cleanTitle || this.pickerBusy.has("subcreate")) return;
    const input = { repositoryId: repoId, title: cleanTitle, parentIssueId: parentId };
    if (String(body || "").trim()) input.body = String(body).trim();
    if (issueTypeId) input.issueTypeId = issueTypeId;
    this.sendEdit(cx, "subcreate", {
      input: { query: CREATE_SUB_ISSUE_MUTATION, variables: { input } },
      timeout: 20_000,
      failed: "Couldn't create sub-issue",
      done: (answer) => {
        const created = answer?.data?.createIssue?.issue;
        if (!created?.number) return false;
        this.setSubIssues([
          ...(this.subIssues ?? []),
          {
            id: created.id || "",
            number: Number(created.number),
            title: created.title || cleanTitle,
            state: String(created.state || "OPEN").toUpperCase(),
            url: created.url || "",
            repoName: created.repository?.nameWithOwner || this.p?.repoName || "",
            issueType: created.issueType?.name ? { name: created.issueType.name, color: String(created.issueType.color || "GRAY").toUpperCase() } : null,
            assignees: [],
          },
        ]);
        this.subIssuesExpanded = true;
      },
      also: (answer) => [answer?.data?.createIssue?.issue ?? {}],
    });
    this.bumpSidebarTick(cx);
  }

  addExistingSubIssue(target, cx) {
    const parentId = this.sidebar?.nodeId;
    if (!parentId || !target?.id) return;
    const busyKey = `subadd:${target.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    if ((this.subIssues ?? []).some((s) => s.id === target.id || (s.number === target.number && s.repoName === target.repoName))) return;
    const prev = [...(this.subIssues ?? [])];
    this.setSubIssues([
      ...prev,
      {
        id: target.id,
        number: Number(target.number),
        title: target.title || `#${target.number}`,
        state: String(target.state || "OPEN").toUpperCase(),
        url: target.url || "",
        repoName: target.repoName || this.p?.repoName || "",
        issueType: null,
        assignees: [],
      },
    ]);
    this.subIssuesExpanded = true;
    this.sendEdit(cx, busyKey, {
      input: { query: ADD_SUB_ISSUE_MUTATION, variables: { issueId: parentId, subIssueId: target.id } },
      failed: `Couldn't link sub-issue #${target.number}`,
      also: () => [target],
      undo: () => this.setSubIssues(prev),
      done: (answer) => {
        const type = answer?.data?.addSubIssue?.subIssue?.issueType;
        if (type?.name) {
          this.subIssues = this.subIssues.map((s) => s.id === target.id ? { ...s, issueType: { name: type.name, color: String(type.color || "GRAY").toUpperCase() } } : s);
        }
      },
    });
    this.bumpSidebarTick(cx);
  }

  removeSubIssue(sub, cx) {
    const parentId = this.sidebar?.nodeId;
    if (!parentId || !sub?.id) return;
    const busyKey = `subrm:${sub.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(this.subIssues ?? [])];
    this.setSubIssues(prev.filter((s) => s.id !== sub.id));
    this.sendEdit(cx, busyKey, {
      input: { query: REMOVE_SUB_ISSUE_MUTATION, variables: { issueId: parentId, subIssueId: sub.id } },
      failed: `Couldn't remove sub-issue #${sub.number}`,
      also: () => [sub],
      undo: () => this.setSubIssues(prev),
    });
    this.bumpSidebarTick(cx);
  }

  setIssueType(typeObj, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.pickerBusy.has("issueType")) return;
    const prev = sb.issueType;
    const clearing = !typeObj || (prev && prev.id === typeObj.id);
    sb.issueType = clearing ? null : typeObj;
    this.sendEdit(cx, "issueType", {
      input: { query: UPDATE_ISSUE_TYPE_MUTATION, variables: { issueId: sb.nodeId, issueTypeId: clearing ? null : typeObj.id } },
      failed: "Couldn't update issue type",
      undo: () => { sb.issueType = prev; },
    });
    this.bumpSidebarTick(cx);
  }

  setIssueField(fieldDef, nextVal, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !fieldDef?.id) return;
    const busyKey = `ifld:${fieldDef.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevFields = [...(sb.issueFields ?? [])];
    const clearing = nextVal == null || nextVal === "";
    const inputObj = { fieldId: fieldDef.id };
    let nextEntry = null;
    if (clearing) {
      inputObj.delete = true;
    } else if (fieldDef.kind === "single_select") {
      inputObj.singleSelectOptionId = nextVal.id;
      nextEntry = {
        id: fieldDef.id,
        name: fieldDef.name,
        kind: "single_select",
        optionId: nextVal.id,
        value: nextVal.name,
        rawValue: nextVal.name,
        color: nextVal.color || "GRAY",
        options: fieldDef.options ?? [],
      };
    } else if (fieldDef.kind === "date") {
      const raw = String(nextVal).trim();
      inputObj.dateValue = raw;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "date", value: formatIsoDate(raw), rawValue: raw };
    } else if (fieldDef.kind === "number") {
      const num = Number(nextVal);
      if (!Number.isFinite(num)) return;
      inputObj.numberValue = num;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "number", value: String(num), rawValue: String(num) };
    } else {
      const txt = String(nextVal);
      inputObj.textValue = txt;
      nextEntry = { id: fieldDef.id, name: fieldDef.name, kind: "text", value: txt, rawValue: txt };
    }

    const without = prevFields.filter((f) => f.id !== fieldDef.id);
    sb.issueFields = nextEntry
      ? [...without, nextEntry].sort((a, b) => {
          const rank = (k) => (k === "single_select" ? 0 : k === "date" ? 1 : 2);
          return rank(a.kind) - rank(b.kind);
        })
      : without;
    this.sendEdit(cx, busyKey, {
      input: { query: SET_ISSUE_FIELD_VALUE_MUTATION, variables: { issueId: sb.nodeId, issueFields: [inputObj] } },
      failed: `Couldn't update ${fieldDef.name}`,
      undo: () => { sb.issueFields = prevFields; },
    });
    this.bumpSidebarTick(cx);
  }

  setProjectField(projectItem, fieldDef, nextVal, cx) {
    const sb = this.sidebar;
    if (!sb?.projects || !projectItem?.id || !projectItem?.projectId || !fieldDef?.id) return;
    const busyKey = `pfld:${projectItem.id}:${fieldDef.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const targetProj = sb.projects.find((p) => p.id === projectItem.id);
    if (!targetProj) return;
    const isStatus = targetProj.statusField?.id === fieldDef.id;
    const targetFld = isStatus
      ? targetProj.statusField
      : (targetProj.extraFields ?? []).find((f) => f.id === fieldDef.id);
    if (!targetFld) return;

    const prevSnap = { value: targetFld.value, rawValue: targetFld.rawValue, color: targetFld.color, optionId: targetFld.optionId };
    let clearing = nextVal == null || nextVal === "";
    let gqlValue = null;

    if (targetFld.kind === "single_select") {
      if (!clearing && targetFld.optionId && targetFld.optionId === nextVal.id) clearing = true;
      targetFld.value = clearing ? "" : nextVal.name;
      targetFld.rawValue = clearing ? "" : nextVal.name;
      targetFld.color = clearing ? "GRAY" : (nextVal.color || "GRAY");
      targetFld.optionId = clearing ? "" : nextVal.id;
      if (!clearing) gqlValue = { singleSelectOptionId: nextVal.id };
    } else if (targetFld.kind === "number") {
      if (!clearing) {
        const num = Number(nextVal);
        if (!Number.isFinite(num)) return;
        targetFld.value = String(num);
        targetFld.rawValue = String(num);
        gqlValue = { number: num };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    } else if (targetFld.kind === "date") {
      if (!clearing) {
        const raw = String(nextVal).trim();
        targetFld.value = formatIsoDate(raw);
        targetFld.rawValue = raw;
        gqlValue = { date: raw };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    } else {
      if (!clearing) {
        const txt = String(nextVal);
        targetFld.value = txt;
        targetFld.rawValue = txt;
        gqlValue = { text: txt };
      } else {
        targetFld.value = "";
        targetFld.rawValue = "";
      }
    }
    if (isStatus) targetProj.status = targetFld.value;
    const ids = { projectId: projectItem.projectId, itemId: projectItem.id, fieldId: fieldDef.id };
    this.sendEdit(cx, busyKey, {
      input: clearing
        ? { query: CLEAR_PROJECT_FIELD_MUTATION, variables: ids }
        : { query: UPDATE_PROJECT_FIELD_MUTATION, variables: { ...ids, value: gqlValue } },
      failed: `Couldn't update ${fieldDef.name}`,
      undo: () => {
        Object.assign(targetFld, prevSnap);
        if (isStatus) targetProj.status = prevSnap.value;
      },
    });
    this.bumpSidebarTick(cx);
  }

  toggleLabel(label, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.issue || !label?.name) return;
    const busyKey = `lbl:${label.name.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevLabels = [...(this.issue.labels ?? [])];
    const has = prevLabels.some((l) => String(l.name || "").toLowerCase() === label.name.toLowerCase());
    this.issue.labels = has
      ? prevLabels.filter((l) => String(l.name || "").toLowerCase() !== label.name.toLowerCase())
      : [...prevLabels, { name: label.name, color: label.color || "", description: label.description || "" }];
    this.sendEdit(cx, busyKey, {
      args: has
        ? ["api", "-X", "DELETE", `repos/${slug}/issues/${num}/labels/${encodeURIComponent(label.name)}`]
        : ["api", "-X", "POST", `repos/${slug}/issues/${num}/labels`, "-f", `labels[]=${label.name}`],
      failed: `Couldn't ${has ? "remove" : "add"} label "${label.name}"`,
      undo: () => { if (this.issue) this.issue.labels = prevLabels; },
    });
    cx.notify();
  }

  toggleAssignee(user, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || !user?.login) return;
    const login = user.login;
    const busyKey = `asg:${login.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(this.sidebar.assignees ?? [])];
    const has = prev.some((a) => a.login.toLowerCase() === login.toLowerCase());
    this.sidebar.assignees = has
      ? prev.filter((a) => a.login.toLowerCase() !== login.toLowerCase())
      : [...prev, { login, avatarUrl: user.avatarUrl || "" }];
    this.sendEdit(cx, busyKey, {
      args: ["api", "-X", has ? "DELETE" : "POST", `repos/${slug}/issues/${num}/assignees`, "-f", `assignees[]=${login}`],
      failed: `Couldn't update assignee ${login}`,
      undo: () => { if (this.sidebar) this.sidebar.assignees = prev; },
    });
    cx.notify();
  }

  toggleReviewer(user, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || !user?.login) return;
    const login = user.login;
    const busyKey = `rev:${login.toLowerCase()}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prevRevs = [...(this.sidebar.reviewers ?? [])];
    const prevSugs = [...(this.sidebar.suggestedReviewers ?? [])];
    const existing = prevRevs.find((r) => !r.isTeam && r.login.toLowerCase() === login.toLowerCase());
    const removingPending = existing?.state === "PENDING";
    if (removingPending) {
      this.sidebar.reviewers = prevRevs.filter((r) => r.login.toLowerCase() !== login.toLowerCase());
    } else {
      this.sidebar.suggestedReviewers = prevSugs.filter((s) => s.login.toLowerCase() !== login.toLowerCase());
      this.sidebar.reviewers = existing
        ? prevRevs.map((r) => (r.login.toLowerCase() === login.toLowerCase() ? { ...r, state: "PENDING" } : r))
        : [...prevRevs, { login, avatarUrl: user.avatarUrl || "", state: "PENDING", isTeam: false }];
    }
    this.sendEdit(cx, busyKey, {
      args: ["api", "-X", removingPending ? "DELETE" : "POST", `repos/${slug}/pulls/${num}/requested_reviewers`, "-f", `reviewers[]=${login}`],
      failed: `Couldn't ${removingPending ? "remove" : "request"} reviewer ${login}`,
      undo: () => {
        if (!this.sidebar) return;
        this.sidebar.reviewers = prevRevs;
        this.sidebar.suggestedReviewers = prevSugs;
      },
    });
    cx.notify();
  }

  toggleProject(proj, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !proj?.id) return;
    const busyKey = `prj:${proj.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const prev = [...(sb.projects ?? [])];
    const existing = prev.find((p) => p.projectId === proj.id);
    if (existing) {
      sb.projects = prev.filter((p) => p.projectId !== proj.id);
    } else {
      sb.projects = [...prev, { id: "", projectId: proj.id, title: proj.title, url: proj.url || "", status: "" }];
    }
    this.sendEdit(cx, busyKey, {
      args: ["api", "graphql", "-f", `projectId=${proj.id}`, ...(existing
        ? ["-f", `itemId=${existing.id}`, "-f", `query=${DELETE_PROJECT_ITEM_MUTATION}`]
        : ["-f", `contentId=${sb.nodeId}`, "-f", `query=${ADD_PROJECT_ITEM_MUTATION}`])],
      failed: `Couldn't ${existing ? "remove from" : "add to"} project "${proj.title}"`,
      undo: () => { sb.projects = prev; },
      done: (answer) => {
        const itemId = answer?.data?.addProjectV2ItemById?.item?.id;
        if (itemId) sb.projects = sb.projects.map((p) => (p.projectId === proj.id ? { ...p, id: itemId } : p));
      },
    });
    cx.notify();
  }

  selectMilestone(ms, cx) {
    const slug = this.p?.repoName;
    const num = this.p?.number;
    if (!slug || !num || !this.sidebar || this.pickerBusy.has("ms")) return;
    const prev = this.sidebar.milestone;
    const clearing = !ms || (prev && prev.number === ms.number);
    this.sidebar.milestone = clearing ? null : ms;
    const path = `repos/${slug}/issues/${num}`;
    this.sendEdit(cx, "ms", {
      args: ["api", "-X", "PATCH", path, "--input", "-"],
      input: { milestone: clearing ? null : ms.number },
      failed: "Couldn't update milestone",
      undo: () => { if (this.sidebar) this.sidebar.milestone = prev; },
    });
    this.bumpSidebarTick(cx);
  }

  toggleDevelopmentLink(target, isPr, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || !target?.id) return;
    const busyKey = `dev:${target.id}`;
    if (this.pickerBusy.has(busyKey)) return;
    const listKey = isPr ? "closingIssues" : "linkedPrs";
    const prev = [...(sb[listKey] ?? [])];
    const has = prev.some((x) => x.number === target.number && x.repoName === target.repoName);
    sb[listKey] = has
      ? prev.filter((x) => !(x.number === target.number && x.repoName === target.repoName))
      : [...prev, target];
    this.sendEdit(cx, busyKey, {
      args: ["api", "graphql",
        "-f", `issueId=${isPr ? target.id : sb.nodeId}`,
        "-f", `prId=${isPr ? sb.nodeId : target.id}`,
        "-f", `query=${has ? REMOVE_CLOSE_ISSUE_REF_MUTATION : ADD_CLOSE_ISSUE_REF_MUTATION}`],
      failed: `Couldn't ${has ? "unlink" : "link"} #${target.number}`,
      also: () => [target],
      undo: () => { sb[listKey] = prev; },
    });
    this.bumpSidebarTick(cx);
  }

  toggleLockConversation(lockReason, cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.pickerBusy.has("lock")) return;
    const prevLocked = Boolean(sb.locked);
    const prevReason = sb.activeLockReason || "";
    const nextLocked = !prevLocked;
    const reason = nextLocked ? (lockReason || "") : "";
    sb.locked = nextLocked;
    sb.activeLockReason = reason;
    this.sendEdit(cx, "lock", {
      args: ["api", "graphql", "-f", `id=${sb.nodeId}`, ...(reason ? ["-f", `reason=${reason}`] : []),
        "-f", `query=${nextLocked ? LOCK_LOCKABLE_MUTATION : UNLOCK_LOCKABLE_MUTATION}`],
      failed: `Couldn't ${nextLocked ? "lock" : "unlock"} conversation`,
      undo: () => { sb.locked = prevLocked; sb.activeLockReason = prevReason; },
    });
    this.bumpSidebarTick(cx);
  }

  toggleSubscription(cx) {
    const sb = this.sidebar;
    if (!sb?.nodeId || this.subToggling) return;
    const prev = sb.viewerSubscription || "SUBSCRIBED";
    const next = prev === "SUBSCRIBED" ? "UNSUBSCRIBED" : "SUBSCRIBED";
    sb.viewerSubscription = next;
    this.subToggling = true;
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await execGh([
        "api", "graphql",
        "-f", `id=${sb.nodeId}`,
        "-f", `state=${next}`,
        "-f", `query=${UPDATE_SUBSCRIPTION_MUTATION}`,
      ], { cwd: "/tmp", timeout: 15_000, write: true });
      if (this.seq !== seq) return;
      this.subToggling = false;
      if (!res || res.code !== 0) {
        sb.viewerSubscription = prev;
        this.flashSidebarError("Couldn't update notification subscription", cx);
        return;
      }
      try {
        const updated = JSON.parse(res.stdout || "{}")?.data?.updateSubscription?.subscribable?.viewerSubscription;
        if (updated) sb.viewerSubscription = String(updated).toUpperCase();
      } catch {}
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
      cx.notify();
    });
  }

  requestSuggestedReviewer(sug, cx) {
    const login = sug?.login;
    if (!login || !this.p?.repoName || !this.p?.number || this.requestingReviewers.has(login)) return;
    this.requestingReviewers.add(login);
    const touch = this.cacheTouch();
    cx.notify();
    const seq = this.seq;
    cx.spawn(async (cx) => {
      const res = await execGh([
        "pr", "edit", String(this.p.number),
        "--repo", this.p.repoName,
        "--add-reviewer", login,
      ], { cwd: "/tmp", timeout: 20_000, write: true });
      if (res?.code === 0) touch();
      if (this.seq !== seq) return;
      this.requestingReviewers.delete(login);
      if (!res || res.code !== 0) {
        this.flashSidebarError(`Couldn't request review from ${login}`, cx);
        return;
      }
      if (this.sidebar) {
        this.sidebar.suggestedReviewers = (this.sidebar.suggestedReviewers ?? []).filter((s) => s.login !== login);
        if (!(this.sidebar.reviewers ?? []).some((r) => r.login.toLowerCase() === login.toLowerCase())) {
          this.sidebar.reviewers = [
            ...(this.sidebar.reviewers ?? []),
            { login, avatarUrl: sug.avatarUrl || "", state: "PENDING", isTeam: false },
          ];
        }
      }
      invalidateGhPrefetch(this.p?.repoName, this.p?.kind, this.p?.number);
      cx.notify();
    });
  }
};
