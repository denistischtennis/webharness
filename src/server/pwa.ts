import type { FastifyReply } from "fastify";

export const pwaManifest = {
  id: "/",
  name: "Workspace Harness",
  short_name: "ompweb",
  description: "Browser workspace for coding-agent sessions.",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#1b1916",
  theme_color: "#1b1916",
  lang: "en",
  categories: ["developer tools", "productivity"],
  icons: [
    {
      src: "/app-icon.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any maskable",
    },
  ],
} as const;

export function sendPwaManifest(reply: FastifyReply) {
  return reply
    .header("Content-Type", "application/manifest+json; charset=utf-8")
    .header("Cache-Control", "no-store")
    .send(pwaManifest);
}
