// Opening a terminal tab that runs something, an agent with its task among them.
import { run, spaces } from "herdr";

// Antigravity CLI (`agy`) rejects bare positional prompts and requires `--prompt-interactive`.
function normalizeAgentLaunch(argv, task) {
  if (!Array.isArray(argv) || !argv.length || !task) return { argv, task };
  const bin = String(argv[0] || "").replace(/^.*\//, "");
  if (
    bin === "agy"
    && !argv.includes("-i")
    && !argv.includes("--prompt-interactive")
    && !argv.includes("-p")
    && !argv.includes("--print")
  ) {
    return { argv: [...argv, "--prompt-interactive", task], task: undefined };
  }
  return { argv, task };
}

// Opens a tab in `spec.space`, or starts a new space when no space is open yet (or `spec.createSpace` is set).
export function openTabOrSpace(spec) {
  if (!spec) return;
  const { argv, task } = normalizeAgentLaunch(spec.argv, spec.task);
  if (spec.space) {
    run("tab.new", {
      space: spec.space,
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.folder ? { folder: spec.folder } : {}),
      ...(argv ? { argv } : {}),
      ...(task ? { task } : {}),
    });
    return;
  }
  if (spec.createSpace || !spaces().length) {
    run("space.new", {
      ...(spec.spaceName ? { name: spec.spaceName } : {}),
      ...(spec.folder ? { folder: spec.folder } : {}),
      ...(spec.name ? { tab: spec.name } : {}),
      ...(argv ? { argv } : {}),
      ...(task ? { task } : {}),
      ...(spec.machine !== undefined ? { machine: spec.machine } : {}),
    });
    return;
  }
  run("tab.new", {
    ...(spec.name ? { name: spec.name } : {}),
    ...(spec.folder ? { folder: spec.folder } : {}),
    ...(argv ? { argv } : {}),
    ...(task ? { task } : {}),
  });
}
