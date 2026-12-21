// Commit graph lane layout algorithm (pvigier / DoltHub / herdr-powertools git-panel).
// Commits arrive newest-first (`git log --date-order`), every commit before its parents.
// `lanes` tracks the columns active below the current row: each slot holds the parent SHA
// that column is waiting for, or null. Ended columns stay null (never spliced) so pass-through
// lines stay straight, and new branches reuse the leftmost empty slot to keep the graph narrow.

export const TOP = 0;
export const MID = 1;
export const BOTTOM = 2;

// commits: [{ sha, parents: [sha], loose? }]
// Returns { rows: [{ lane, color, lines }], width }
// Each line is [fromLane, fromY, toLane, toY, color, loose].
export function layoutLanes(commits) {
  const lanes = [];
  let colors = 0;
  let width = 0;

  const free = () => {
    const at = lanes.indexOf(null);
    if (at >= 0) return at;
    lanes.push(null);
    return lanes.length - 1;
  };
  const waiting = (sha) => lanes.findIndex((l) => l && l.sha === sha);

  const rows = commits.map((commit) => {
    const lines = [];
    let lane = waiting(commit.sha);
    let color;
    if (lane < 0) {
      lane = free();
      color = colors++;
    } else {
      color = lanes[lane].color;
    }

    for (let i = 0; i < lanes.length; i++) {
      const l = lanes[i];
      if (!l) continue;
      if (l.sha === commit.sha) {
        lines.push([i, TOP, lane, MID, l.color, l.loose]);
        lanes[i] = null;
      } else {
        lines.push([i, TOP, i, BOTTOM, l.color, l.loose]);
      }
    }

    lanes[lane] = null;
    commit.parents.forEach((parent, n) => {
      let to = waiting(parent);
      if (n === 0) {
        const loose = commit.loose ? 1 : 0;
        if (to < 0 || to > lane) {
          to = lane;
          lanes[lane] = { sha: parent, color, loose };
        }
        lines.push([lane, MID, to, BOTTOM, color, loose]);
        return;
      }
      if (to < 0) {
        to = free();
        lanes[to] = { sha: parent, color: colors++, loose: 0 };
      }
      lines.push([lane, MID, to, BOTTOM, lanes[to].color, 0]);
    });

    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    for (const l of lines) width = Math.max(width, l[0] + 1, l[2] + 1);
    width = Math.max(width, lane + 1);
    return { lane, color, lines };
  });

  return { rows, width };
}
