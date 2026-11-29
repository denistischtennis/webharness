#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";

const file = process.env.OMP_CONFIG_FIXTURE;
if (!file) process.exit(2);
const [area, action, key, raw] = process.argv.slice(2);
if (area !== "config" || !["get", "set", "list"].includes(action ?? ""))
  process.exit(2);
const current = JSON.parse(await readFile(file, "utf8")) as Record<
  string,
  unknown
>;
if (action === "list") {
  process.stdout.write(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(current).map(([entry, value]) => [entry, { value }]),
      ),
    ),
  );
} else if (!key) process.exit(2);
else if (action === "get") {
  process.stdout.write(JSON.stringify({ key, value: current[key] }));
} else {
  current[key] = JSON.parse(raw ?? "null");
  await writeFile(file, JSON.stringify(current));
  process.stdout.write("saved");
}
