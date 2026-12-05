"use client";

import { useState } from "react";
import type {
  FieldCatalogDto,
  FieldDefinitionDto,
  FieldKind,
  ProjectDto,
} from "@nodera/contracts";

const fieldKinds: Array<{ id: FieldKind; label: string }> = [
  { id: "text", label: "Text" },
  { id: "decimal", label: "Decimal number" },
  { id: "date", label: "Date" },
  { id: "boolean", label: "Boolean" },
  { id: "member", label: "Active workspace member" },
  { id: "singleSelect", label: "Single select" },
];

type OptionDraft = { id?: string; label: string };
type Command = (
  command: string,
  payload: Record<string, unknown>,
) => Promise<any>;

export function FieldSettingsClient({
  project,
  initialCatalog,
  csrf,
  apiOrigin,
}: {
  project: ProjectDto;
  initialCatalog: FieldCatalogDto;
  csrf: string;
  apiOrigin: string;
}) {
  const [catalog, setCatalog] = useState(initialCatalog);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<FieldKind>("text");
  const [required, setRequired] = useState(false);
  const [options, setOptions] = useState<OptionDraft[]>([{ label: "" }]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function request(path: string, options?: RequestInit) {
    const response = await fetch(`${apiOrigin}${path}`, {
      ...options,
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf,
        ...options?.headers,
      },
    });
    const body = await response.json();
    if (!response.ok) {
      const reason = body.error?.details?.reasonCode;
      throw new Error(
        `${body.error?.message ?? "The request failed."}${reason ? ` (${reason})` : ""}`,
      );
    }
    return body;
  }

  const runCommand: Command = (command, payload) =>
    request(`/api/v1/projects/${project.id}/commands/${command}`, {
      method: "POST",
      body: JSON.stringify({ ...payload, idempotencyKey: crypto.randomUUID() }),
    });

  async function refresh() {
    const next = await request(`/api/v1/projects/${project.id}/fields`);
    setCatalog(next);
  }

  async function createField(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await runCommand("create_field", {
        name,
        kind,
        requiredOnTransition: required,
        options:
          kind === "singleSelect"
            ? options.map((option) => ({ label: option.label }))
            : [],
      });
      setName("");
      setRequired(false);
      setOptions([{ label: "" }]);
      await refresh();
      setNotice(
        `Created ${result.data.name} with stable field ID ${result.data.id}.`,
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Field creation failed.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="item-transitions"
      aria-labelledby="custom-fields-heading"
    >
      <h2 id="custom-fields-heading">Typed custom fields</h2>
      <p className="help">
        Definitions belong to this project. Renaming a field or option changes
        its display label without changing its UUID or any stored item value.
      </p>
      {error && (
        <p className="error" role="alert" data-testid="field-settings-error">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status" data-testid="field-settings-notice">
          {notice}
        </p>
      )}
      <section className="create-panel">
        <h2>Create a custom field</h2>
        <form onSubmit={createField}>
          <div className="settings-grid">
            <div className="field">
              <label htmlFor="new-field-name">Field name</label>
              <input
                id="new-field-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                maxLength={120}
                disabled={!project.permissions.canAdminister || pending}
              />
            </div>
            <div className="field">
              <label htmlFor="new-field-kind">Field kind</label>
              <select
                id="new-field-kind"
                value={kind}
                onChange={(event) => setKind(event.target.value as FieldKind)}
                disabled={!project.permissions.canAdminister || pending}
              >
                {fieldKinds.map((fieldKind) => (
                  <option key={fieldKind.id} value={fieldKind.id}>
                    {fieldKind.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label className="check-field">
            <input
              type="checkbox"
              checked={required}
              onChange={(event) => setRequired(event.target.checked)}
              disabled={!project.permissions.canAdminister || pending}
              data-testid="new-field-required"
            />
            Required before transitions
          </label>
          {kind === "singleSelect" && (
            <fieldset className="option-editor">
              <legend>Single-select options</legend>
              {options.map((option, index) => (
                <div className="option-editor-row" key={index}>
                  <label htmlFor={`new-option-${index}`}>
                    Option {index + 1}
                  </label>
                  <input
                    id={`new-option-${index}`}
                    value={option.label}
                    onChange={(event) =>
                      setOptions((current) =>
                        current.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? { ...candidate, label: event.target.value }
                            : candidate,
                        ),
                      )
                    }
                    required
                    maxLength={120}
                    disabled={!project.permissions.canAdminister || pending}
                  />
                </div>
              ))}
              <button
                type="button"
                className="button small"
                onClick={() =>
                  setOptions((current) => [...current, { label: "" }])
                }
                disabled={!project.permissions.canAdminister || pending}
              >
                Add option
              </button>
            </fieldset>
          )}
          <button
            className="button primary"
            disabled={!project.permissions.canAdminister || pending}
          >
            Create field
          </button>
        </form>
      </section>
      <div
        className="field-definition-list"
        data-testid="field-definition-list"
      >
        {catalog.fields.map((field) => (
          <FieldEditor
            key={field.id}
            field={field}
            canAdminister={project.permissions.canAdminister}
            runCommand={runCommand}
            refresh={refresh}
            setError={setError}
            setNotice={setNotice}
          />
        ))}
      </div>
      {catalog.fields.length === 0 && (
        <p className="empty-state">
          No project custom fields have been defined.
        </p>
      )}
    </section>
  );
}

function FieldEditor({
  field,
  canAdminister,
  runCommand,
  refresh,
  setError,
  setNotice,
}: {
  field: FieldDefinitionDto;
  canAdminister: boolean;
  runCommand: Command;
  refresh: () => Promise<void>;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [name, setName] = useState(field.name);
  const [required, setRequired] = useState(field.requiredOnTransition);
  const [options, setOptions] = useState<OptionDraft[]>(field.options);
  const [pending, setPending] = useState(false);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await runCommand("update_field", {
        fieldId: field.id,
        name,
        requiredOnTransition: required,
        ...(field.kind === "singleSelect"
          ? {
              options: options.map((option) => ({
                id: option.id,
                label: option.label,
              })),
            }
          : {}),
      });
      setName(result.data.name);
      setRequired(result.data.requiredOnTransition);
      setOptions(result.data.options);
      await refresh();
      setNotice(
        `Saved ${result.data.name}; field ID ${field.id} and existing values were preserved.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Field update failed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="settings-panel field-definition-card" onSubmit={save}>
      <div className="toolbar">
        <div>
          <h3>{field.name}</h3>
          <span className="help">
            {fieldKinds.find((kind) => kind.id === field.kind)?.label}
          </span>
        </div>
        <code className="stable-id" data-testid={`field-id-${field.id}`}>
          {field.id}
        </code>
      </div>
      <div className="field">
        <label htmlFor={`field-name-${field.id}`}>
          Display name for {field.name}
        </label>
        <input
          id={`field-name-${field.id}`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={120}
          disabled={!canAdminister || pending}
          data-testid={`field-name-${field.id}`}
        />
      </div>
      <label className="check-field">
        <input
          type="checkbox"
          checked={required}
          onChange={(event) => setRequired(event.target.checked)}
          disabled={!canAdminister || pending}
          data-testid={`field-required-${field.id}`}
        />
        Required before transitions for {field.name}
      </label>
      {field.kind === "singleSelect" && (
        <fieldset className="option-editor">
          <legend>Options with stable IDs</legend>
          {options.map((option, index) => (
            <div
              className="option-editor-row"
              key={option.id ?? `new-${index}`}
            >
              <label htmlFor={`option-${field.id}-${index}`}>
                Option {index + 1} for {field.name}
              </label>
              <input
                id={`option-${field.id}-${index}`}
                value={option.label}
                onChange={(event) =>
                  setOptions((current) =>
                    current.map((candidate, candidateIndex) =>
                      candidateIndex === index
                        ? { ...candidate, label: event.target.value }
                        : candidate,
                    ),
                  )
                }
                required
                maxLength={120}
                disabled={!canAdminister || pending}
                data-testid={`option-${option.id ?? `new-${index}`}`}
              />
              {option.id && <code className="stable-id">{option.id}</code>}
            </div>
          ))}
          <button
            type="button"
            className="button small"
            onClick={() => setOptions((current) => [...current, { label: "" }])}
            disabled={!canAdminister || pending}
          >
            Add option to {field.name}
          </button>
        </fieldset>
      )}
      <button
        className="button"
        disabled={!canAdminister || pending}
        data-testid={`save-field-${field.id}`}
      >
        Save field {field.name}
      </button>
    </form>
  );
}
