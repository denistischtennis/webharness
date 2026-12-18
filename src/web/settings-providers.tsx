import { Plus, Trash2, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import type {
  CustomModelInput,
  CustomProviderInput,
  ModelCatalog,
  ProviderCatalog,
} from "../shared/portal.ts";

export function providerInitials(name: string): string {
  return name
    .split(/[\s-]+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

export function ProviderCard({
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

export function CustomProviderEditor({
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
