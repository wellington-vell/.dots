// What waits for you, as inbox-panel lists it and panel-rail counts it.
import { shared, setShared } from "herdr";

// Finished agents you dismissed: address -> the finish it was for, so the next finish shows again.
const DISMISSED = "hub.inbox.dismissed";
const finish = (a) => a.since ?? a.seq;

// { blocked, done } agents, pull requests whose checks failed (ci) and review requests (reviews).
export function inboxOf(agents, gh) {
  const dismissed = shared(DISMISSED) ?? {};
  return {
    blocked: agents.filter((a) => a.status === "blocked"),
    done: agents.filter((a) => a.status === "done" && dismissed[a.address] !== finish(a)),
    ci: (gh?.prs ?? []).filter((p) => p.ci === "fail"),
    reviews: gh?.reviews ?? [],
  };
}
export const inboxCount = (agents, gh) => Object.values(inboxOf(agents, gh)).reduce((n, list) => n + list.length, 0);

export function dismissFinished(address, agents) {
  const before = shared(DISMISSED) ?? {};
  const kept = agents.filter((a) => a.status === "done" && (a.address === address || before[a.address] === finish(a)));
  setShared(DISMISSED, Object.fromEntries(kept.map((a) => [a.address, finish(a)])));
}
