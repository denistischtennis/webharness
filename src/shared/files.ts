import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const textPreviewMaxBytes = 256 * 1024;
export const imagePreviewMaxBytes = 10 * 1024 * 1024;
export const documentPreviewMaxBytes = 10 * 1024 * 1024;

const imageMime: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};
const audioMime: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  weba: "audio/webm",
  webm: "audio/webm",
};
const language: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  h: "c",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  less: "css",
  json: "json",
  jsonl: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  md: "markdown",
  mdx: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
  tf: "hcl",
  hcl: "hcl",
  diff: "diff",
  patch: "diff",
  proto: "protobuf",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  mk: "makefile",
  env: "bash",
  gitignore: "bash",
  txt: "text",
};

function fileBasename(path: string): string {
  return path.replaceAll("\\", "/").split("/").at(-1) ?? "";
}

export function fileExtension(path: string): string {
  return fileBasename(path).toLowerCase().split(".").at(-1) ?? "";
}

export function fileLanguage(path: string): string {
  const name = fileBasename(path).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile."))
    return "dockerfile";
  if (name === ".env" || name.startsWith(".env.")) return "bash";
  if (name === "makefile" || name === "gnumakefile") return "makefile";
  return language[fileExtension(path)] ?? "text";
}

export type FilePreviewKind =
  | "text"
  | "image"
  | "audio"
  | "pdf"
  | "docx"
  | "binary";

export function filePresentation(path: string): {
  mime: string;
  previewKind: FilePreviewKind;
} {
  const extension = fileExtension(path);
  if (imageMime[extension])
    return { mime: imageMime[extension], previewKind: "image" };
  if (audioMime[extension])
    return { mime: audioMime[extension], previewKind: "audio" };
  if (extension === "pdf")
    return { mime: "application/pdf", previewKind: "pdf" };
  if (extension === "docx") {
    return {
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      previewKind: "docx",
    };
  }
  return { mime: "text/plain; charset=utf-8", previewKind: "text" };
}
