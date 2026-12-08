import { ArrowDown, ArrowUp } from "lucide-react";
import type {
  HarnessSetting,
  HarnessSettingInput,
  HarnessSettingsResponse,
  SettingValue,
} from "../shared/settings.ts";
import {
  type InterfacePreferences,
  writeInterfacePreferences,
} from "./preferences.ts";

const interfaceControls: readonly {
  key: keyof Omit<InterfacePreferences, "activeRunDelivery">;
  label: string;
  description: string;
}[] = [
  {
    key: "keepToolCallsCollapsed",
    label: "Keep tool calls collapsed",
    description: "Show compact tool headers until you open them.",
  },
  {
    key: "expandThinking",
    label: "Expand thinking blocks by default",
    description:
      "Open new thinking blocks and keep them outside Process details.",
  },
  {
    key: "hideToolActivityWhileWorking",
    label: "Hide tool activity while working",
    description: "Fold a running turn's activity into one Process row.",
  },
  {
    key: "showToolCallsOutsideProcess",
    label: "Show tool calls outside Process details",
    description: "Keep each tool call visible as its own transcript row.",
  },
  {
    key: "neverFoldToolActivity",
    label: "Never fold tool activity",
    description: "Show thinking and tool calls as separate rows in every turn.",
  },
  {
    key: "completionSound",
    label: "Completion sound",
    description: "Play a tone when an active run finishes.",
  },
];

export function InterfaceSettings({
  value,
  onChange,
}: {
  value: InterfacePreferences;
  onChange: (value: InterfacePreferences) => void;
}) {
  const update = (next: InterfacePreferences) => {
    writeInterfacePreferences(next);
    onChange(next);
  };
  return (
    <section
      className="settings-panel"
      aria-labelledby="interface-settings-title"
    >
      <h2 id="interface-settings-title">Interface &amp; Behavior</h2>
      <p className="settings-subtitle">
        Browser-local presentation, completion sound, and active-run submission.
      </p>
      <div className="setting-list">
        {interfaceControls.map(({ key, label, description }) => (
          <label className="setting-row" key={key}>
            <span>
              <strong>{label}</strong>
              <small className="setting-description">{description}</small>
            </span>
            <input
              type="checkbox"
              checked={value[key]}
              onChange={(event) =>
                update({ ...value, [key]: event.currentTarget.checked })
              }
            />
          </label>
        ))}
        <label className="setting-row">
          <span>
            <strong>Message during active run</strong>
            <small className="setting-description">
              Steer the current run or deliver a follow-up after it finishes.
            </small>
          </span>
          <select
            className="setting-select"
            aria-label="Message during active run"
            value={value.activeRunDelivery}
            onChange={(event) =>
              update({
                ...value,
                activeRunDelivery: event.currentTarget.value as
                  | "steering"
                  | "followUp",
              })
            }
          >
            <option value="followUp">Queue follow-up</option>
            <option value="steering">Steer current run</option>
          </select>
        </label>
      </div>
    </section>
  );
}

function SettingControl({
  setting,
  disabled,
  onChange,
}: {
  setting: HarnessSetting;
  disabled: boolean;
  onChange: (value: SettingValue) => void;
}) {
  if (setting.type === "boolean")
    return (
      <input
        type="checkbox"
        checked={setting.value}
        disabled={disabled}
        aria-label={setting.label}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    );
  if (setting.type === "select")
    return (
      <select
        className="setting-select"
        value={setting.value}
        disabled={disabled}
        aria-label={setting.label}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        {setting.options.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    );
  if (setting.type === "number")
    return (
      <input
        className="setting-number"
        type="number"
        value={setting.value}
        min={setting.min}
        max={setting.max}
        step={setting.step}
        disabled={disabled}
        aria-label={setting.label}
        onChange={(event) => {
          const value = event.currentTarget.valueAsNumber;
          if (Number.isFinite(value)) onChange(value);
        }}
      />
    );
  const labels = new Map(
    setting.options.map(({ value, label }) => [value, label]),
  );
  return (
    <ol className="ordered-setting" aria-label={setting.label}>
      {setting.value.map((entry, index) => (
        <li key={entry}>
          <span>{labels.get(entry) ?? entry}</span>
          <button
            type="button"
            className="ordered-action"
            aria-label={`Move ${labels.get(entry) ?? entry} up`}
            disabled={disabled || index === 0}
            onClick={() => {
              const next = [...setting.value];
              [next[index - 1], next[index]] = [
                next[index] ?? "",
                next[index - 1] ?? "",
              ];
              onChange(next);
            }}
          >
            <ArrowUp size={13} />
          </button>
          <button
            type="button"
            className="ordered-action"
            aria-label={`Move ${labels.get(entry) ?? entry} down`}
            disabled={disabled || index === setting.value.length - 1}
            onClick={() => {
              const next = [...setting.value];
              [next[index], next[index + 1]] = [
                next[index + 1] ?? "",
                next[index] ?? "",
              ];
              onChange(next);
            }}
          >
            <ArrowDown size={13} />
          </button>
        </li>
      ))}
    </ol>
  );
}

export function NativeSettingsGroups({
  title,
  description,
  groups,
  harness,
  busy,
  onChange,
}: {
  title: string;
  description: string;
  groups: HarnessSettingsResponse["groups"];
  harness: string | null;
  busy: string | null;
  onChange: (input: HarnessSettingInput & { harness: string | null }) => void;
}) {
  return (
    <section className="settings-panel" aria-labelledby={`settings-${title}`}>
      <h2 id={`settings-${title}`}>{title}</h2>
      <p className="settings-subtitle">{description}</p>
      {groups.map((group) => (
        <div className="native-settings-group" key={group.id}>
          <h3>{group.label}</h3>
          <div className="setting-list">
            {group.settings.map((setting) => (
              <div className="setting-row" key={setting.id}>
                <span>
                  <strong>{setting.label}</strong>
                  <small className="setting-description">
                    {setting.description}
                  </small>
                </span>
                <SettingControl
                  setting={setting}
                  disabled={busy !== null}
                  onChange={(next) =>
                    onChange({ id: setting.id, value: next, harness })
                  }
                />
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
