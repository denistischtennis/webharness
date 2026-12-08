import { spawn } from "node:child_process";
import {
  type GitChange,
  type GitDiffInput,
  type GitDiffResponse,
  type GitStatusResponse,
  gitDiffResponse,
  gitStatusResponse,
} from "../shared/git.ts";

const maxGitBytes = 512 * 1024;
const maxChanges = 2000;
const gitEnvironment = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_EXTERNAL_DIFF: "",
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

const gitTimeoutMs = 10_000;

type GitResult = {
  code: number | null;
  output: Buffer;
  truncated: boolean;
  timedOut: boolean;
};

function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  const { promise, resolve, reject } = Promise.withResolvers<GitResult>();
  const child = spawn(
    "git",
    [
      "-c",
      "core.pager=cat",
      "-c",
      "diff.external=",
      "-c",
      "diff.mnemonicPrefix=false",
      ...args,
    ],
    {
      cwd,
      env: gitEnvironment,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, gitTimeoutMs);
  child.stdout.on("data", (chunk: Buffer) => {
    if (size >= maxGitBytes) return;
    const remaining = maxGitBytes - size;
    chunks.push(chunk.subarray(0, remaining));
    size += Math.min(chunk.length, remaining);
    if (chunk.length > remaining || size >= maxGitBytes) {
      truncated = true;
      child.kill("SIGTERM");
    }
  });
  child.once("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once("close", (code) => {
    clearTimeout(timer);
    resolve({ code, output: Buffer.concat(chunks), truncated, timedOut });
  });
  return promise;
}

const kindOf = (code: string): GitChange["kind"] => {
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  if (code === "C") return "copied";
  if (code === "?") return "untracked";
  if (code === "U") return "conflicted";
  return "modified";
};

function statusChanges(output: string): GitChange[] {
  const records = output.split("\0");
  const changes: GitChange[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (
      !record ||
      (record[0] !== "1" &&
        record[0] !== "2" &&
        record[0] !== "u" &&
        record[0] !== "?")
    )
      continue;
    if (record[0] === "?") {
      changes.push({
        path: record.slice(2),
        area: "unstaged",
        kind: "untracked",
      });
      continue;
    }
    // "1" records have 9 fields, "2" have 10, and unmerged "u" have 11
    // (u XY sub m1 m2 m3 mW h1 h2 h3 before the path).
    const fieldCounts: Record<string, number | undefined> = {
      "1": 9,
      "2": 10,
      u: 11,
    };
    const fieldCount = fieldCounts[record[0] ?? ""] ?? 9;
    const fields = record.split(" ", fieldCount);
    const xy = fields[1] ?? "..";
    const path = record
      .split(" ")
      .slice(fieldCount - 1)
      .join(" ");
    const previousPath = record[0] === "2" ? records[++index] : undefined;
    if (record[0] === "u") {
      changes.push({ path, area: "unstaged", kind: "conflicted" });
      continue;
    }
    if (xy[0] !== ".")
      changes.push({
        path,
        ...(previousPath ? { previousPath } : {}),
        area: "staged",
        kind: kindOf(xy[0] ?? "M"),
      });
    if (xy[1] !== ".")
      changes.push({
        path,
        ...(previousPath ? { previousPath } : {}),
        area: "unstaged",
        kind: kindOf(xy[1] ?? "M"),
      });
  }
  return changes;
}

export async function readGitStatus(cwd: string): Promise<GitStatusResponse> {
  const result = await runGit(cwd, [
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
  ]);
  if (result.timedOut) throw new Error("Git status timed out.");
  if (result.code === 128)
    return gitStatusResponse.parse({
      repository: false,
      branch: null,
      head: null,
      changes: [],
      truncated: false,
    });
  if (result.code !== 0 && !result.truncated)
    throw new Error("Git status failed.");
  const output = result.output.toString("utf8");
  const records = output.split("\0");
  const head = records.find((record) => record.startsWith("# branch.oid "));
  const branch = records.find((record) => record.startsWith("# branch.head "));
  const changes = statusChanges(output);
  const truncated = result.truncated || changes.length > maxChanges;
  return gitStatusResponse.parse({
    repository: true,
    branch:
      branch?.slice("# branch.head ".length) === "(detached)"
        ? null
        : (branch?.slice("# branch.head ".length) ?? null),
    head:
      head?.slice("# branch.oid ".length) === "(initial)"
        ? null
        : (head?.slice("# branch.oid ".length) ?? null),
    changes: changes.slice(0, maxChanges),
    truncated,
  });
}

export async function readGitDiff(
  cwd: string,
  input: GitDiffInput,
): Promise<GitDiffResponse> {
  const status = await readGitStatus(cwd);
  const change = status.changes.find(
    ({ area, path }) => area === input.area && path === input.path,
  );
  if (!change) throw new Error("Git change not found.");
  const baseArgs = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--dst-prefix=b/",
    "--no-renames",
  ];
  const result =
    change.kind === "untracked"
      ? await runGit(cwd, [
          ...baseArgs,
          "--no-index",
          "--",
          "/dev/null",
          input.path,
        ])
      : await runGit(cwd, [
          ...baseArgs,
          ...(input.area === "staged" ? ["--cached"] : []),
          "--",
          input.path,
        ]);
  if (result.timedOut) throw new Error("Git diff timed out.");
  if (
    result.code !== 0 &&
    !result.truncated &&
    !(change.kind === "untracked" && result.code === 1)
  )
    throw new Error("Git diff failed.");
  const raw = result.output.toString("utf8");
  const binary = /^(?:GIT binary patch|Binary files )/m.test(raw);
  return gitDiffResponse.parse({
    ...input,
    content: binary
      ? raw.replace(/GIT binary patch[\s\S]*$/m, "GIT binary patch\n")
      : raw,
    binary,
    truncated: result.truncated,
  });
}
