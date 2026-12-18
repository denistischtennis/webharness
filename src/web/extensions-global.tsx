import { Cpu, Download, PlugZap, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type GlobalMcps,
  type GlobalSkills,
  type GlobalTools,
  globalMcps,
  globalSkills,
  globalTools,
} from "../shared/session.ts";

function GlobalSkillsEditor() {
  const [catalog, setCatalog] = useState<GlobalSkills | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/skills", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(
            payload?.error ?? "Global Skills could not be loaded.",
          );
        setCatalog(globalSkills.parse(payload));
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global Skills could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function mutate(path: string, body: unknown, success: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global Skill action failed.");
      setCatalog(globalSkills.parse(payload));
      setNotice(success);
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Skill action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function install(file: File) {
    if (busy) return;
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 6 * 1024 * 1024
    ) {
      setNotice("Choose a ZIP no larger than 6 MiB.");
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    await mutate(
      "/api/account/skills",
      { archive: btoa(binary) },
      "Global Skill installed in every workspace.",
    );
  }
  return (
    <section className="managed-extensions" aria-label="Global Skills">
      <header>
        <div>
          <PlugZap size={15} />
          <strong>Global Skills</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global Skill"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop a Skill ZIP</strong>
          <span>
            Installed account-wide in every existing and future OMP workspace.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global Skill ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose ZIP
        </button>
      </fieldset>
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.name}>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/skills/${encodeURIComponent(item.name)}/download`}
              download={`${item.name}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${item.name} from every workspace? This cannot be undone.`,
                  )
                )
                  void mutate(
                    "/api/account/skills/remove",
                    { name: item.name },
                    "Global Skill removed from every workspace.",
                  );
              }}
            >
              <Trash2 size={14} />
            </button>
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED ZIP" : "CUSTOM ZIP"} · OMP ·{" "}
                {item.description}
              </small>
            </span>
          </div>
        ))}
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

/** Workspace-specific bundle controls rendered only inside that workspace. */

function GlobalMcpsEditor() {
  const [catalog, setCatalog] = useState<GlobalMcps | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/mcps", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(payload?.error ?? "Global MCPs could not be loaded.");
        const parsed = globalMcps.parse(payload);
        setCatalog(parsed);
        setSelected(
          new Set(
            parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
          ),
        );
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global MCPs could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function install(file: File) {
    if (busy) return;
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 6 * 1024 * 1024
    ) {
      setNotice("Choose an MCP ZIP no larger than 6 MiB.");
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archive: btoa(binary) }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          payload?.error ?? "Global MCP ZIP installation failed.",
        );
      const parsed = globalMcps.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global MCP ZIP installed in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global MCP removal failed.");
      const parsed = globalMcps.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global MCP removed from every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function apply() {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: [...selected] }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          payload?.error ?? "Global MCP selection could not be applied.",
        );
      setCatalog(globalMcps.parse(payload));
      setNotice("Global MCPs updated in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="managed-extensions" aria-label="Global MCPs">
      <header>
        <div>
          <PlugZap size={15} />
          <strong>Global MCPs</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global MCP"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop an MCP ZIP</strong>
          <span>
            Uploaded server code is account-global and runs inside compatible
            workspaces. Install only trusted packages.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global MCP ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose MCP ZIP
        </button>
      </fieldset>
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.id}>
            <input
              type="checkbox"
              aria-label={`Enable ${item.name}`}
              checked={selected.has(item.id)}
              onChange={(event) =>
                setSelected((current) => {
                  const next = new Set(current);
                  if (event.currentTarget.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED MCP ZIP" : "CUSTOM MCP ZIP"} ·{" "}
                {item.harnesses.join(" · ")} · {item.description}
              </small>
            </span>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/mcps/${encodeURIComponent(item.id)}/download`}
              download={`${item.id}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${item.name} from every workspace? This cannot be undone.`,
                  )
                )
                  void remove(item.id);
              }}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="managed-extension-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void apply()}
        >
          Apply global MCPs
        </button>
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

function GlobalToolsEditor() {
  const [catalog, setCatalog] = useState<GlobalTools | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/tools", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(
            payload?.error ?? "Global Tools could not be loaded.",
          );
        const parsed = globalTools.parse(payload);
        setCatalog(parsed);
        setSelected(
          new Set(
            parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
          ),
        );
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global Tools could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function install(file: File) {
    if (busy) return;
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 2 * 1024 * 1024 * 1024
    ) {
      setNotice("Choose a Tool ZIP no larger than 2 GiB.");
      return;
    }
    setBusy(true);
    setProgress(0);
    setNotice(null);
    try {
      const payload = await new Promise<unknown>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("PUT", "/api/account/tools/install");
        request.setRequestHeader("Content-Type", "application/zip");
        request.upload.onprogress = (event) => {
          if (event.lengthComputable)
            setProgress(Math.round((event.loaded / event.total) * 100));
        };
        request.onerror = () => reject(new Error("Global Tool upload failed."));
        request.onload = () => {
          try {
            const result = JSON.parse(request.responseText || "null");
            if (request.status < 200 || request.status >= 300)
              reject(
                new Error(result?.error ?? "Global Tool installation failed."),
              );
            else resolve(result);
          } catch (failure) {
            reject(
              failure instanceof Error
                ? failure
                : new Error("Global Tool installation failed."),
            );
          }
        };
        request.send(file);
      });
      const parsed = globalTools.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global Tool installed in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Tool action failed.",
      );
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }
  async function action(path: string, body: object, success: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global Tool action failed.");
      const parsed = globalTools.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice(success);
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Tool action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="managed-extensions" aria-label="Global Tools">
      <header>
        <div>
          <Cpu size={15} />
          <strong>Global Tools</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global Tool"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop a Tool ZIP</strong>
          <span>
            Tools are trusted executables available to every harness. A ZIP
            needs root tool.json metadata and declared command paths.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global Tool ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose Tool ZIP
        </button>
      </fieldset>
      {progress !== null && <div className="notice">Uploading {progress}%</div>}
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.id}>
            <input
              type="checkbox"
              aria-label={`Enable ${item.name}`}
              checked={selected.has(item.id)}
              onChange={(event) =>
                setSelected((current) => {
                  const next = new Set(current);
                  if (event.currentTarget.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED TOOL" : "CUSTOM TOOL ZIP"} · v
                {item.version} · {item.commands.join(" · ")} ·{" "}
                {item.description}
              </small>
            </span>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/tools/${encodeURIComponent(item.id)}/download`}
              download={`${item.id}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${item.name} from every workspace? This cannot be undone.`,
                  )
                )
                  void action(
                    "/api/account/tools/remove",
                    { id: item.id },
                    "Global Tool removed from every workspace.",
                  );
              }}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="managed-extension-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() =>
            void action(
              "/api/account/tools",
              { enabled: [...selected] },
              "Global Tools updated in every workspace.",
            )
          }
        >
          Apply global Tools
        </button>
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

export function GlobalExtensionsSettings() {
  return (
    <div className="settings-stack">
      <section
        className="settings-panel"
        aria-labelledby="global-extensions-title"
      >
        <h2 id="global-extensions-title">Global Skills, MCPs & Tools</h2>
        <p className="settings-subtitle">
          Account-global integrations apply to every existing and future
          workspace. Manage each workspace bundle from that workspace.
        </p>
      </section>
      <GlobalSkillsEditor />
      <GlobalMcpsEditor />
      <GlobalToolsEditor />
    </div>
  );
}
