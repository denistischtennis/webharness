// Stamps dist/version.json with the browser bundle's build identity.
// The API exposes the same identity (assembly version + WH_BUILD_VERSION)
// in the portal payload; the UI compares the git SHAs and warns when the
// served shell and the API come from different builds.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

let gitSha = "unknown";
try {
  gitSha =
    execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim() || gitSha;
} catch {
  // Not a git checkout (e.g. a source tarball): the stamp stays "unknown"
  // and the UI suppresses the mismatch warning for unknown builds.
}

writeFileSync(
  new URL("../dist/version.json", import.meta.url),
  `${JSON.stringify(
    {
      version: typeof pkg.version === "string" ? pkg.version : "unknown",
      gitSha,
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
);
