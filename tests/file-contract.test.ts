import assert from "node:assert/strict";
import { test } from "node:test";
import {
  documentPreviewMaxBytes,
  fileLanguage,
  filePresentation,
  imagePreviewMaxBytes,
  textPreviewMaxBytes,
} from "../src/shared/files.ts";
import {
  fileContentResponse,
  workspaceDownloadInput,
  workspaceMkdirInput,
  workspaceMkdirResponse,
  workspaceUploadInput,
  workspaceUploadResponse,
} from "../src/shared/session.ts";

test("file previews use webharness limits and presentation metadata", () => {
  assert.equal(textPreviewMaxBytes, 256 * 1024);
  assert.equal(imagePreviewMaxBytes, 10 * 1024 * 1024);
  assert.equal(documentPreviewMaxBytes, 10 * 1024 * 1024);
  assert.deepEqual(filePresentation("docs/logo.png"), {
    mime: "image/png",
    previewKind: "image",
  });
  assert.deepEqual(filePresentation("docs/manual.pdf"), {
    mime: "application/pdf",
    previewKind: "pdf",
  });
  assert.equal(fileLanguage("README.md"), "markdown");
  assert.equal(fileLanguage("Dockerfile.dev"), "dockerfile");
});

test("file contracts reject traversal and describe bounded previews", () => {
  assert.equal(
    workspaceDownloadInput.safeParse({
      path: "../secret",
      disposition: "attachment",
    }).success,
    false,
  );
  assert.deepEqual(
    fileContentResponse.parse({
      path: "README.md",
      content: "# Fixture",
      language: "markdown",
      mime: "text/plain; charset=utf-8",
      previewKind: "text",
      size: 9,
      truncated: false,
    }),
    {
      path: "README.md",
      content: "# Fixture",
      language: "markdown",
      mime: "text/plain; charset=utf-8",
      previewKind: "text",
      size: 9,
      truncated: false,
    },
  );
});

test("workspace mkdir contracts reject empty, absolute, and traversal paths", () => {
  assert.equal(workspaceMkdirInput.safeParse({ path: "" }).success, false);
  assert.equal(workspaceMkdirInput.safeParse({ path: "/abs" }).success, false);
  assert.equal(workspaceMkdirInput.safeParse({ path: "../x" }).success, false);
  assert.equal(
    workspaceMkdirInput.safeParse({ path: "projects/alpha" }).success,
    true,
  );
  assert.deepEqual(workspaceMkdirResponse.parse({ path: "projects/alpha" }), {
    path: "projects/alpha",
  });
});

test("workspace upload chunks require an integer offset and gate eof", () => {
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      offset: 0,
      eof: false,
    }).success,
    true,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      offset: 4,
      eof: true,
    }).success,
    true,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      eof: true,
    }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      offset: 1.5,
    }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      offset: -1,
    }).success,
    false,
  );
});
test("workspace upload contracts require a relative path and valid base64", () => {
  assert.equal(
    workspaceUploadInput.safeParse({ path: "", content: "aGk=" }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "../secret",
      content: "aGk=",
    }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "/abs.txt",
      content: "aGk=",
    }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "!!!",
    }).success,
    false,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/big.bin",
      content: "QUJD".repeat(2_097_153),
    }).success,
    true,
  );
  assert.equal(
    workspaceUploadInput.safeParse({
      path: "docs/a.md",
      content: "aGk=",
      mime: "text/markdown",
    }).success,
    false,
  );
  assert.deepEqual(workspaceUploadResponse.parse({ path: "docs/a.md" }), {
    path: "docs/a.md",
  });
});
