import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readGitDiff, readGitStatus } from "../src/runner/git.ts";
import { gitDiffInput } from "../src/shared/git.ts";

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run("git", args, { cwd });

test("reads staged, unstaged, renamed, deleted and untracked changes with bounded diffs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "fixture@example.test");
  await git(root, "config", "user.name", "Fixture");
  await writeFile(join(root, "modified file.txt"), "before\n");
  await writeFile(join(root, "renamed.txt"), "rename\n");
  await writeFile(join(root, "deleted.txt"), "delete\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "fixture");

  await writeFile(join(root, "modified file.txt"), "staged\n");
  await git(root, "add", "modified file.txt");
  await writeFile(join(root, "modified file.txt"), "staged\nunstaged\n");
  await git(root, "mv", "renamed.txt", "renamed file.txt");
  await git(root, "rm", "deleted.txt");
  await writeFile(join(root, "untracked file.txt"), "new\n");
  await writeFile(join(root, ":(glob)literal.txt"), "literal\n");
  await writeFile(join(root, "binary.dat"), Buffer.from([0, 1, 2, 3]));

  const status = await readGitStatus(root);
  assert.equal(status.repository, true);
  assert.equal(status.branch, "main");
  assert.match(status.head ?? "", /^[0-9a-f]{40}$/);
  assert.ok(
    status.changes.some(
      ({ area, kind, path }) =>
        area === "staged" &&
        kind === "modified" &&
        path === "modified file.txt",
    ),
  );
  assert.ok(
    status.changes.some(
      ({ area, kind, path }) =>
        area === "unstaged" &&
        kind === "modified" &&
        path === "modified file.txt",
    ),
  );
  assert.ok(
    status.changes.some(
      ({ kind, path, previousPath }) =>
        kind === "renamed" &&
        path === "renamed file.txt" &&
        previousPath === "renamed.txt",
    ),
  );
  assert.ok(
    status.changes.some(
      ({ kind, path }) => kind === "deleted" && path === "deleted.txt",
    ),
  );
  assert.ok(
    status.changes.some(
      ({ kind, path }) => kind === "untracked" && path === "untracked file.txt",
    ),
  );

  const staged = await readGitDiff(root, {
    area: "staged",
    path: "modified file.txt",
  });
  assert.match(staged.content, /\+staged/);
  const untracked = await readGitDiff(root, {
    area: "unstaged",
    path: "untracked file.txt",
  });
  assert.match(untracked.content, /\+new/);
  assert.equal(untracked.binary, false);
  const literal = await readGitDiff(root, {
    area: "unstaged",
    path: ":(glob)literal.txt",
  });
  assert.match(literal.content, /\+literal/);
  const binary = await readGitDiff(root, {
    area: "unstaged",
    path: "binary.dat",
  });
  assert.equal(binary.binary, true);
  assert.doesNotMatch(binary.content, /literal/);
});

test("Git contracts reject paths outside the workspace and report non-repositories", async (t) => {
  assert.equal(
    gitDiffInput.safeParse({ area: "staged", path: "../secret" }).success,
    false,
  );
  const root = await mkdtemp(join(tmpdir(), "wh-not-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await readGitStatus(root), {
    repository: false,
    branch: null,
    head: null,
    changes: [],
    truncated: false,
  });
});
