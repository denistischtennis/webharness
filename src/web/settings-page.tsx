import {
  Bot,
  Brain,
  CircleAlert,
  Cpu,
  KeyRound,
  PlugZap,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import type {
  CustomModelInput,
  CustomProviderInput,
  ModelCatalog,
  ProviderCatalog,
} from "../shared/portal.ts";
import {
  type AccountSettingsResponse,
  accountSettingsResponse,
  type HarnessSettingInput,
  type HarnessSettingsResponse,
  updateSettingsResponse,
} from "../shared/settings.ts";
import { GlobalExtensionsSettings } from "./extensions-pages.tsx";
import { rawRequest } from "./portal-client.ts";
import {
  type InterfacePreferences,
  readInterfacePreferences,
} from "./preferences.ts";
import {
  InterfaceSettings,
  NativeSettingsGroups,
} from "./settings-controls.tsx";
import { type SettingsTab, viewUrl } from "./view.ts";

export function SettingsPage({
  models,
  providers,
  menuButton,
  initialTab = "interface",
  onRefresh,
}: {
  models: ModelCatalog;
  providers: ProviderCatalog;
  menuButton: ReactNode;
  initialTab?: SettingsTab;
  onRefresh: () => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [preferences, setPreferences] = useState<InterfacePreferences>(
    readInterfacePreferences,
  );
  const [agentSettings, setAgentSettings] =
    useState<AccountSettingsResponse | null>(null);
  const [settingBusy, setSettingBusy] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [customDraft, setCustomDraft] = useState<CustomProviderInput | null>(
    null,
  );
  const [customEditing, setCustomEditing] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/settings", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok)
          throw new Error(payload?.error ?? "Agent defaults are unavailable.");
        setAgentSettings(accountSettingsResponse.parse(payload));
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : "Agent defaults are unavailable.",
          );
      });
    return () => abort.abort();
  }, []);

  async function updateAgentSetting(
    input: HarnessSettingInput & { harness: string | null },
  ) {
    if (settingBusy || !agentSettings) return;
    setSettingBusy(input.id);
    setError(null);
    try {
      await rawRequest("POST", "/account/settings", input);
      setAgentSettings((current) => {
        if (!current) return current;
        if (input.harness) {
          return {
            ...current,
            harnesses: current.harnesses.map((harness) => {
              if (harness.id !== input.harness) return harness;
              const updated = updateSettingsResponse(
                { groups: harness.groups },
                input,
              );
              return updated ? { ...harness, groups: updated.groups } : harness;
            }),
          };
        }
        const updated = updateSettingsResponse(
          { groups: current.global },
          input,
        );
        return updated ? { ...current, global: updated.groups } : current;
      });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The setting could not be saved.",
      );
    } finally {
      setSettingBusy(null);
    }
  }

  const globalGroups = (...ids: string[]): HarnessSettingsResponse["groups"] =>
    agentSettings?.global.filter(({ id }) => ids.includes(id)) ?? [];

  async function disconnectProvider(id: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", `/account/providers/${id}/disconnect`, {});
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function connectProvider(
    event: FormEvent<HTMLFormElement>,
    providerId: string,
  ) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get("apiKey") ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", "/account/providers", { providerId, apiKey });
      form.reset();
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  function newCustomProvider() {
    const used = new Set(providers.map(({ id }) => id));
    let id = "custom";
    for (let suffix = 2; used.has(id); suffix++) id = `custom-${suffix}`;
    setCustomDraft({
      id,
      name: "Custom provider",
      baseUrl: "http://127.0.0.1:11434/",
      apiFormat: "openai",
      auth: "none",
      apiKey: "",
      models: [],
    });
    setCustomEditing(false);
    setSelectedProvider(null);
    setTestResult(null);
  }

  function editCustomProvider(providerId: string) {
    const provider = providers.find(({ id }) => id === providerId);
    if (!provider?.custom) return;
    setCustomDraft({
      id: provider.id,
      name: provider.name,
      apiFormat: provider.apiFormat,
      baseUrl: provider.baseUrl,
      auth: provider.auth === "none" ? "none" : "api_key",
      apiKey: "",
      models: models
        .filter(({ providerId: candidate }) => candidate === provider.id)
        .map(
          ({
            id,
            providerId: _providerId,
            apiFormat: _apiFormat,
            custom: _custom,
            ...model
          }) => ({
            ...model,
            id: id.slice(provider.id.length + 1),
          }),
        ),
    });
    setCustomEditing(true);
    setSelectedProvider(null);
    setTestResult(null);
  }

  function updateCustomModel(index: number, model: CustomModelInput) {
    setCustomDraft((current) => {
      if (!current) return current;
      const models = [...current.models];
      models[index] = model;
      return { ...current, models };
    });
  }

  async function saveCustomProvider(event: FormEvent) {
    event.preventDefault();
    if (!customDraft || busy) return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", "/account/custom-providers", customDraft);
      setCustomEditing(false);
      setCustomDraft(null);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The provider could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function testCustomProvider() {
    if (!customDraft || busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const result = (await rawRequest(
        "POST",
        "/account/custom-providers/test",
        {
          baseUrl: customDraft.baseUrl,
          apiFormat: customDraft.apiFormat,
          auth: customDraft.auth,
          apiKey: customDraft.apiKey,
        },
      )) as { ok?: boolean; status?: number | null };
      setTestResult(
        result.ok
          ? `Connection succeeded${result.status ? ` · HTTP ${result.status}` : ""}`
          : `Connection failed${result.status ? ` · HTTP ${result.status}` : ""}`,
      );
    } catch (failure) {
      setTestResult(
        failure instanceof Error ? failure.message : "Connection failed",
      );
    } finally {
      setBusy(false);
    }
  }

  async function deleteCustomProvider(providerId: string) {
    if (busy || !window.confirm("Delete this provider and all of its models?"))
      return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest(
        "POST",
        `/account/custom-providers/${providerId}/delete`,
        {},
      );
      setCustomDraft(null);
      setCustomEditing(false);
      setSelectedProvider(null);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The provider could not be deleted.",
      );
    } finally {
      setBusy(false);
    }
  }

  const connectedProviders = providers.filter(({ connected }) => connected);
  const availableProviders = providers.filter(({ connected }) => !connected);
  const filteredAvailable = availableProviders.filter((provider) => {
    const query = providerFilter.trim().toLowerCase();
    return (
      !query ||
      provider.name.toLowerCase().includes(query) ||
      provider.id.toLowerCase().includes(query)
    );
  });
  const selected = providers.find(({ id }) => id === selectedProvider);
  const modelsFor = (providerId: string) =>
    models.filter(({ providerId: candidate }) => candidate === providerId);

  const tabItems = [
    [
      "interface",
      "Interface & Behavior",
      "Presentation, sound, and submit behavior",
      SlidersHorizontal,
    ],
    [
      "safety",
      "Tool Safety & Approvals",
      "Shared approval policy",
      ShieldCheck,
    ],
    ["models", "Reasoning Defaults", "Account-wide effort default", Cpu],
    ["agent", "Agent & Intelligence", "Compaction, memory, and retry", Brain],
    [
      "providers",
      "API Keys & Providers",
      "Connected accounts, keys, and models",
      KeyRound,
    ],
    ["omp", "Oh My Pi", "OMP-specific execution settings", Bot],
    [
      "extensions",
      "Global Integrations",
      "Account-wide Skills, MCPs, and Tools",
      PlugZap,
    ],
  ] as const;
  const tabs = (
    <nav className="settings-nav" aria-label="Settings categories">
      {tabItems.map(([id, label, description, Icon]) => (
        <button
          type="button"
          key={id}
          className={
            tab === id ? "settings-nav-item active" : "settings-nav-item"
          }
          aria-current={tab === id ? "page" : undefined}
          onClick={() => {
            setTab(id);
            setSelectedProvider(null);
            window.history.replaceState(
              null,
              "",
              viewUrl({ kind: "settings", tab: id }),
            );
          }}
        >
          <Icon size={16} />
          <span>
            <strong>{label}</strong>
            <small>{description}</small>
          </span>
        </button>
      ))}
    </nav>
  );

  return (
    <main className="main settings-page">
      <header className="topbar">
        {menuButton}
        <div className="breadcrumb">
          <h1>Settings</h1>
        </div>
      </header>
      <div className="settings-body">
        {tabs}
        <div className="settings-content">
          {error && (
            <div className="notice error" role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}
          {tab === "interface" ? (
            <InterfaceSettings value={preferences} onChange={setPreferences} />
          ) : tab === "safety" ? (
            <NativeSettingsGroups
              title="Tool Safety & Approvals"
              description="Account-wide safety defaults synchronized to every workspace harness."
              groups={globalGroups("Tool Safety & Approvals")}
              harness={null}
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "agent" ? (
            <NativeSettingsGroups
              title="Agent & Intelligence"
              description="Account-wide context maintenance, learning, and recovery defaults."
              groups={globalGroups(
                "Context Compaction",
                "Memory & Auto-Learn",
                "Automatic Retry",
              )}
              harness={null}
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "omp" ? (
            <NativeSettingsGroups
              title="Oh My Pi"
              description="Settings provided only by the Oh My Pi harness adapter."
              groups={
                agentSettings?.harnesses.find(({ id }) => id === "omp")
                  ?.groups ?? []
              }
              harness="omp"
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "extensions" ? (
            <GlobalExtensionsSettings />
          ) : tab === "models" ? (
            <NativeSettingsGroups
              title="Reasoning Defaults"
              description="Default effort level for thinking-capable models across harnesses."
              groups={globalGroups("Reasoning Defaults")}
              harness={null}
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : customDraft ? (
            <CustomProviderEditor
              draft={customDraft}
              editing={customEditing}
              busy={busy}
              testResult={testResult}
              onChange={setCustomDraft}
              onModelChange={updateCustomModel}
              onSave={saveCustomProvider}
              onTest={() => void testCustomProvider()}
              onCancel={() => {
                setCustomEditing(false);
                setCustomDraft(null);
              }}
              onDelete={() => void deleteCustomProvider(customDraft.id)}
            />
          ) : selected ? (
            <section
              className="settings-panel"
              aria-labelledby="provider-detail-title"
            >
              <button
                type="button"
                className="settings-back"
                onClick={() => setSelectedProvider(null)}
              >
                ← Back to providers
              </button>
              <div className="provider-detail-card">
                <div className="provider-heading">
                  <span className="provider-icon">
                    {providerInitials(selected.name)}
                  </span>
                  <div>
                    <h2 id="provider-detail-title">{selected.name}</h2>
                    <code>{selected.id}</code>
                  </div>
                  <span
                    className={
                      selected.connected
                        ? "settings-badge ok"
                        : "settings-badge"
                    }
                  >
                    {selected.connected ? "Connected" : "Not connected"}
                  </span>
                </div>
                {!!modelsFor(selected.id).length && (
                  <div className="provider-models">
                    {modelsFor(selected.id).map((model) => (
                      <span className="provider-model-name" key={model.id}>
                        {model.name}
                      </span>
                    ))}
                  </div>
                )}
                {selected.custom ? (
                  <div className="provider-detail-actions">
                    <p className="provider-help">
                      Custom endpoint with {modelsFor(selected.id).length}{" "}
                      configured models.
                    </p>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => editCustomProvider(selected.id)}
                    >
                      Edit provider
                    </button>
                  </div>
                ) : selected.connected ? (
                  <div className="provider-detail-actions">
                    <p className="provider-help">
                      The credential is encrypted server-side and is never
                      returned to the browser or workspace.
                    </p>
                    <button
                      type="button"
                      className="secondary danger-action"
                      disabled={busy}
                      onClick={() => void disconnectProvider(selected.id)}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : selected.auth === "oauth" ? (
                  <p className="empty-line">
                    OAuth connection is not configured by the operator yet.
                  </p>
                ) : (
                  <form
                    className="provider-key-form"
                    onSubmit={(event) =>
                      void connectProvider(event, selected.id)
                    }
                  >
                    <label>
                      API key
                      <input
                        name="apiKey"
                        type="password"
                        required
                        minLength={8}
                        maxLength={4096}
                        placeholder="Paste API key"
                        autoComplete="off"
                      />
                    </label>
                    <p className="provider-help">
                      Stored encrypted for this account. The key cannot be read
                      back after saving.
                    </p>
                    <button type="submit" className="primary" disabled={busy}>
                      Connect provider
                    </button>
                  </form>
                )}
              </div>
            </section>
          ) : (
            <section
              className="settings-panel"
              aria-labelledby="providers-title"
            >
              <div className="settings-title-row">
                <div>
                  <h2 id="providers-title">API Keys &amp; Providers</h2>
                  <p className="settings-subtitle">
                    Connect a listed provider or add an OpenAI-compatible or
                    Anthropic Messages endpoint.
                  </p>
                </div>
                <button
                  type="button"
                  className="primary add-provider"
                  onClick={newCustomProvider}
                >
                  <Plus size={14} /> Add custom provider
                </button>
              </div>
              {!!connectedProviders.length && (
                <>
                  <div className="settings-group-label">
                    Connected providers ({connectedProviders.length})
                  </div>
                  <div className="provider-grid">
                    {connectedProviders.map((provider) => (
                      <ProviderCard
                        key={provider.id}
                        provider={provider}
                        models={modelsFor(provider.id)}
                        connected
                        onOpen={() =>
                          provider.custom
                            ? editCustomProvider(provider.id)
                            : setSelectedProvider(provider.id)
                        }
                      />
                    ))}
                  </div>
                </>
              )}
              <div className="provider-add-header">
                <div className="settings-group-label">
                  Add provider integration
                </div>
                <label className="provider-search">
                  <Search size={14} />
                  <span className="sr-only">Search providers</span>
                  <input
                    value={providerFilter}
                    onChange={(event) =>
                      setProviderFilter(event.currentTarget.value)
                    }
                    placeholder="Search providers to connect…"
                  />
                </label>
              </div>
              <div className="provider-grid">
                {filteredAvailable.map((provider) => (
                  <ProviderCard
                    key={provider.id}
                    provider={provider}
                    models={modelsFor(provider.id)}
                    connected={false}
                    onOpen={() =>
                      provider.custom
                        ? editCustomProvider(provider.id)
                        : setSelectedProvider(provider.id)
                    }
                  />
                ))}
              </div>
              {!filteredAvailable.length && (
                <p className="settings-empty">
                  No providers match your search.
                </p>
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

function providerInitials(name: string): string {
  return name
    .split(/[\s-]+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function ProviderCard({
  provider,
  models,
  connected,
  onOpen,
}: {
  provider: ProviderCatalog[number];
  models: ModelCatalog;
  connected: boolean;
  onOpen: () => void;
}) {
  return (
    <article className="provider-grid-card">
      <div className="provider-heading">
        <span className="provider-icon">{providerInitials(provider.name)}</span>
        <div>
          <strong>{provider.name}</strong>
          <code>{provider.id}</code>
        </div>
        <span className={connected ? "settings-badge ok" : "settings-badge"}>
          {connected
            ? "Connected"
            : provider.auth === "oauth"
              ? "OAuth"
              : "API key"}
        </span>
      </div>
      {!!models.length && (
        <div className="provider-models">
          {models.slice(0, 3).map((model) => (
            <span key={model.id}>{model.name}</span>
          ))}
          {models.length > 3 && <small>+{models.length - 3} more</small>}
        </div>
      )}
      <div className="provider-card-footer">
        <span>
          {models.length} {models.length === 1 ? "model" : "models"}
        </span>
        <button type="button" className="secondary" onClick={onOpen}>
          {connected
            ? "Manage"
            : provider.auth === "oauth"
              ? "Sign in"
              : "Set key"}
        </button>
      </div>
    </article>
  );
}

function parseOptionalTokenLimit(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function EffortLevelsEditor({
  model,
  onChange,
}: {
  model: CustomModelInput;
  onChange: (model: CustomModelInput) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const values = draft
      .split(/[\s,]+/)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => /^[a-z][a-z0-9_-]{0,31}$/.test(value));
    if (!values.length) return;
    onChange({
      ...model,
      efforts: [...new Set([...model.efforts, ...values])].slice(0, 16),
    });
    setDraft("");
  };

  return (
    <fieldset className="effort-levels">
      <legend>Effort levels</legend>
      <ul className="effort-level-list" aria-label="Configured effort levels">
        {model.efforts.map((effort) => (
          <li className="effort-level" key={effort}>
            {effort}
            <button
              type="button"
              aria-label={`Remove ${effort} effort`}
              onClick={() =>
                onChange({
                  ...model,
                  efforts: model.efforts.filter((value) => value !== effort),
                })
              }
            >
              <X size={12} />
            </button>
          </li>
        ))}
        {!model.efforts.length && <li className="muted">None configured</li>}
      </ul>
      <div className="effort-level-add">
        <label>
          Add effort levels
          <input
            value={draft}
            pattern="[a-z][a-z0-9_\-]*(?:[\s,]+[a-z][a-z0-9_\-]*)*"
            maxLength={527}
            placeholder="low, medium, high"
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              add();
            }}
          />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={!draft.trim()}
          onClick={add}
        >
          <Plus size={14} /> Add
        </button>
      </div>
    </fieldset>
  );
}

function CustomProviderEditor({
  draft,
  editing,
  busy,
  testResult,
  onChange,
  onModelChange,
  onSave,
  onTest,
  onCancel,
  onDelete,
}: {
  draft: CustomProviderInput;
  editing: boolean;
  busy: boolean;
  testResult: string | null;
  onChange: (draft: CustomProviderInput) => void;
  onModelChange: (index: number, model: CustomModelInput) => void;
  onSave: (event: FormEvent) => void;
  onTest: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const set = <K extends keyof CustomProviderInput>(
    key: K,
    value: CustomProviderInput[K],
  ) => onChange({ ...draft, [key]: value });

  return (
    <section className="settings-panel" aria-labelledby="custom-provider-title">
      <button type="button" className="settings-back" onClick={onCancel}>
        ← Back to providers
      </button>
      <div className="settings-title-row">
        <div>
          <h2 id="custom-provider-title">Custom provider</h2>
          <p className="settings-subtitle">
            OpenAI-compatible or Anthropic Messages endpoint, credentials,
            models, pricing, and reasoning effort levels.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() =>
            set("models", [
              ...draft.models,
              {
                id: "model",
                name: "Model",
                upstream: "model",
                reasoning: false,
                efforts: [],
                contextWindow: undefined,
                maxOutputTokens: undefined,
                imageInput: false,
                inputUsdPerMillion: 0,
                outputUsdPerMillion: 0,
              },
            ])
          }
        >
          <Plus size={14} /> Add model
        </button>
      </div>
      <form className="custom-provider-form" onSubmit={onSave}>
        <fieldset className="provider-detail-card">
          <legend>Provider</legend>
          <div className="custom-fields two-column">
            <label>
              Provider ID
              <input
                required
                pattern="[a-z][a-z0-9\-]{0,99}"
                value={draft.id}
                readOnly={editing}
                onChange={(event) => set("id", event.currentTarget.value)}
              />
            </label>
            <label>
              Display name
              <input
                required
                maxLength={200}
                value={draft.name}
                onChange={(event) => set("name", event.currentTarget.value)}
              />
            </label>
          </div>
          <div className="custom-fields two-column">
            <label>
              Base URL
              <input
                required
                type="url"
                value={draft.baseUrl}
                placeholder="http://127.0.0.1:11434/"
                onChange={(event) => set("baseUrl", event.currentTarget.value)}
              />
            </label>
            <label>
              API format
              <select
                value={draft.apiFormat}
                onChange={(event) =>
                  set(
                    "apiFormat",
                    event.currentTarget.value as "openai" | "anthropic",
                  )
                }
              >
                <option value="openai">OpenAI-compatible</option>
                <option value="anthropic">Anthropic Messages</option>
              </select>
            </label>
          </div>
          <div className="custom-fields two-column">
            <label>
              Authentication
              <select
                value={draft.auth}
                onChange={(event) =>
                  set("auth", event.currentTarget.value as "api_key" | "none")
                }
              >
                <option value="none">No API key</option>
                <option value="api_key">Bearer API key</option>
              </select>
            </label>
            {draft.auth === "api_key" && (
              <label>
                API key
                <input
                  type="password"
                  maxLength={4096}
                  value={draft.apiKey ?? ""}
                  placeholder="Leave blank to keep existing key"
                  onChange={(event) => set("apiKey", event.currentTarget.value)}
                />
              </label>
            )}
          </div>
          <div className="provider-test-row">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={onTest}
            >
              Test connection
            </button>
            {testResult && <span>{testResult}</span>}
          </div>
        </fieldset>

        <div className="custom-model-list">
          {draft.models.map((model, index) => (
            <fieldset
              className="provider-detail-card custom-model-card"
              // biome-ignore lint/suspicious/noArrayIndexKey: positional fields; keying by the editable model id remounts the form on every keystroke.
              key={index}
            >
              <legend>Model {index + 1}</legend>
              <button
                type="button"
                className="icon remove-model"
                aria-label={`Remove ${model.name}`}
                onClick={() =>
                  set(
                    "models",
                    draft.models.filter(
                      (_entry, candidate) => candidate !== index,
                    ),
                  )
                }
              >
                <Trash2 size={15} />
              </button>
              <div className="custom-fields three-column">
                <label>
                  Model ID
                  <input
                    required
                    value={model.id}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        id: event.currentTarget.value,
                      })
                    }
                  />
                </label>
                <label>
                  Display name
                  <input
                    required
                    value={model.name}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        name: event.currentTarget.value,
                      })
                    }
                  />
                </label>
                <label>
                  Upstream model
                  <input
                    required
                    value={model.upstream}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        upstream: event.currentTarget.value,
                      })
                    }
                  />
                </label>
              </div>
              <label className="reasoning-check">
                <input
                  type="checkbox"
                  checked={model.reasoning}
                  onChange={(event) =>
                    onModelChange(index, {
                      ...model,
                      reasoning: event.currentTarget.checked,
                    })
                  }
                />
                Reasoning model
              </label>
              <label className="reasoning-check">
                <input
                  type="checkbox"
                  checked={model.imageInput}
                  onChange={(event) =>
                    onModelChange(index, {
                      ...model,
                      imageInput: event.currentTarget.checked,
                    })
                  }
                />
                Image input
              </label>
              {model.reasoning && (
                <EffortLevelsEditor
                  model={model}
                  onChange={(updated) => onModelChange(index, updated)}
                />
              )}
              <div className="model-token-limits">
                <strong>Token limits</strong>
                <div className="custom-fields two-column">
                  <label>
                    Context window (tokens)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      placeholder="128000"
                      value={model.contextWindow ?? ""}
                      onChange={(event) =>
                        onModelChange(index, {
                          ...model,
                          contextWindow: parseOptionalTokenLimit(
                            event.currentTarget.value,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Max output tokens
                    <input
                      type="number"
                      min="1"
                      step="1"
                      placeholder="16384"
                      value={model.maxOutputTokens ?? ""}
                      onChange={(event) =>
                        onModelChange(index, {
                          ...model,
                          maxOutputTokens: parseOptionalTokenLimit(
                            event.currentTarget.value,
                          ),
                        })
                      }
                    />
                  </label>
                </div>
              </div>
              <div className="custom-fields two-column">
                <label>
                  Input USD / million tokens
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={model.inputUsdPerMillion}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        inputUsdPerMillion: Number(event.currentTarget.value),
                      })
                    }
                  />
                </label>
                <label>
                  Output USD / million tokens
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={model.outputUsdPerMillion}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        outputUsdPerMillion: Number(event.currentTarget.value),
                      })
                    }
                  />
                </label>
              </div>
            </fieldset>
          ))}
          {!draft.models.length && (
            <p className="settings-empty">
              No models configured. Add at least one model before using this
              provider.
            </p>
          )}
        </div>

        <div className="custom-provider-actions">
          <div>
            {draft.id !== "custom" && (
              <button
                type="button"
                className="secondary danger-action"
                disabled={busy}
                onClick={onDelete}
              >
                Delete provider
              </button>
            )}
          </div>
          <div>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary save-provider"
              disabled={busy || !draft.models.length}
            >
              Save provider
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
