import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const textPreviewMaxBytes = 256 * 1024;
export const documentPreviewMaxBytes = 10 * 1024 * 1024;

/** `file://` URI for an absolute path, percent-encoding each segment. */
export function fileUri(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

export interface MaterializedAttachment {
  readonly path: string;
  /** False when an identical file already existed and was reused. */
  readonly created: boolean;
}

/**
 * Write attachments into `dir`, returning one entry per input file in order.
 * Names are sanitized, identical content reuses the existing file and name
 * collisions gain a `-N` suffix so repeated uploads never clobber each other.
 * `created` lets callers clean up only the files they own when a prompt loses
 * a race against another prompt carrying the same attachment.
 */
export async function materializeAttachments(
  dir: string,
  files: readonly { name: string; mime?: string; data: string }[],
): Promise<MaterializedAttachment[]> {
  await mkdir(dir, { recursive: true });
  const resolveOne = async (file: {
    name: string;
    mime?: string;
    data: string;
  }): Promise<MaterializedAttachment> => {
    const sanitized =
      [...basename(file.name)]
        .map((char) =>
          char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? "_" : char,
        )
        .join("") || "file";
    const raw = /^\.+$/.test(sanitized) ? "file" : sanitized;
    const dot = raw.lastIndexOf(".");
    const stem = dot > 0 ? raw.slice(0, dot) : raw;
    const ext = dot > 0 ? raw.slice(dot) : "";
    const content = Buffer.from(file.data, "base64");
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const candidate = join(
        dir,
        attempt === 0 ? raw : `${stem}-${attempt}${ext}`,
      );
      const details = await lstat(candidate).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (details && (!details.isFile() || details.size !== content.length))
        continue;
      const existing = details
        ? await readFile(candidate).catch(() => undefined)
        : undefined;
      if (existing === undefined) {
        // A racing writer may win first; the next iteration then compares.
        const failure = await writeFile(candidate, content, {
          flag: "wx",
          mode: 0o600,
        }).then(
          () => undefined,
          (error: NodeJS.ErrnoException) => error,
        );
        if (failure === undefined) return { path: candidate, created: true };
        if (failure.code !== "EEXIST") throw failure;
        continue;
      }
      if (existing.equals(content)) return { path: candidate, created: false };
    }
    throw new Error(`Could not store attachment ${raw}.`);
  };
  const paths: MaterializedAttachment[] = [];
  for (const file of files) paths.push(await resolveOne(file));
  return paths;
}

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
