import type { ServerResponse } from "node:http";

function json(res: ServerResponse, payload: unknown): true {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
  return true;
}

function download(
  res: ServerResponse,
  filename: string,
  payload: string,
): true {
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.end(payload);
  return true;
}

const pubmed = (enabled: boolean) => ({
  id: "pubmed",
  name: "PubMed",
  description: "Search biomedical literature",
  harnesses: ["omp", "claude"],
  preloaded: true,
  enabled,
});

const idapro = (enabled: boolean) => ({
  id: "idapro",
  name: "IDA Pro 9.4",
  description: "Disassembler",
  version: "9.4",
  commands: ["ida", "idat"],
  preloaded: true,
  enabled,
});

export function handleAccountCatalogRequest(
  path: string,
  method: string | undefined,
  body: string,
  res: ServerResponse,
): boolean {
  if (path === "/api/account/skills/uploaded/download" && method === "GET")
    return download(res, "uploaded.zip", "skill-zip");
  if (path === "/api/account/mcps/pubmed/download" && method === "GET")
    return download(res, "pubmed.zip", "mcp-zip");
  if (path === "/api/account/mcps" && method === "GET")
    return json(res, { workspaceCount: 1, items: [pubmed(true)] });
  if (path === "/api/account/mcps" && method === "POST")
    return json(res, {
      workspaceCount: 1,
      items: [pubmed(body.includes("pubmed"))],
    });
  if (path === "/api/account/mcps/install" && method === "POST")
    return json(res, {
      workspaceCount: 1,
      items: [
        {
          id: "uploaded-mcp",
          name: "Uploaded MCP",
          description: "Uploaded server",
          harnesses: ["omp", "claude"],
          preloaded: false,
          enabled: true,
        },
      ],
    });
  if (path === "/api/account/mcps/remove" && method === "POST")
    return json(res, { workspaceCount: 1, items: [] });
  if (path === "/api/account/tools/idapro/download" && method === "GET")
    return download(res, "idapro.zip", "idapro-zip");
  if (path === "/api/account/tools/custom-tool/download" && method === "GET")
    return download(res, "custom-tool.zip", "tool-zip");
  if (path === "/api/account/tools" && method === "GET")
    return json(res, { workspaceCount: 1, items: [idapro(true)] });
  if (path === "/api/account/tools" && method === "POST")
    return json(res, {
      workspaceCount: 1,
      items: [idapro(body.includes("idapro"))],
    });
  if (path === "/api/account/tools/install" && method === "PUT")
    return json(res, {
      workspaceCount: 1,
      items: [
        {
          id: "custom-tool",
          name: "Custom Tool",
          description: "Custom executable",
          version: "1.0.0",
          commands: ["custom-tool"],
          preloaded: false,
          enabled: true,
        },
      ],
    });
  if (path === "/api/account/tools/remove" && method === "POST")
    return json(res, { workspaceCount: 1, items: [] });
  return false;
}
