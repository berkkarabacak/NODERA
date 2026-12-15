"use client";

import { useState, useEffect } from "react";
import type {
  FieldCatalogDto,
  FieldDefinitionDto,
  ItemTransitionDto,
  WorkItemDto,
} from "@nodera/contracts";

export function ItemFieldsClient({
  projectId,
  item,
  catalog,
  canWrite,
  csrf,
  apiOrigin,
  onSaved,
}: {
  projectId: string;
  item: WorkItemDto;
  catalog: FieldCatalogDto;
  canWrite: boolean;
  csrf: string;
  apiOrigin: string;
  onSaved: (item: WorkItemDto, transitions: ItemTransitionDto[]) => void;
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(
      catalog.fields.map((field) => [
        field.id,
        item.fields?.find((value) => value.fieldId === field.id)?.value ?? "",
      ]),
    ),
  );
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  useEffect(() => {
    if (baseVersion === null)
      setDraft(
        Object.fromEntries(
          catalog.fields.map((field) => [
            field.id,
            item.fields?.find((v) => v.fieldId === field.id)?.value ?? "",
          ]),
        ),
      );
  }, [baseVersion, item.fields, catalog.fields]);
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

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    setNotice("");
    try {
      const fields = Object.fromEntries(
        catalog.fields.map((field) => [
          field.id,
          submittedValue(field, draft[field.id]),
        ]),
      );
      const result = await request(
        `/api/v1/projects/${projectId}/commands/update_item`,
        {
          method: "POST",
          body: JSON.stringify({
            itemId: item.id,
            fields,
            expectedVersion: baseVersion ?? item.version,
            idempotencyKey: crypto.randomUUID(),
          }),
        },
      );
      const transitionData = await request(
        `/api/v1/projects/${projectId}/items/${item.id}/transitions`,
      );
      setBaseVersion(null);
      onSaved(result.data, transitionData.transitions);
      setNotice(`Saved typed custom fields for ${result.data.key}.`);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Saving fields failed.",
      );
    } finally {
      setPending(false);
    }
  }

  if (catalog.fields.length === 0)
    return (
      <section className="item-transitions">
        <h2>Custom fields</h2>
        <p className="help">No custom fields are defined for this project.</p>
      </section>
    );

  return (
    <section className="item-transitions" aria-labelledby="item-fields-heading">
      <h2 id="item-fields-heading">Custom fields</h2>
      <p className="help">
        Values are validated against this project&apos;s definitions. Required
        fields must be present before an otherwise allowed transition.
      </p>
      {error && (
        <p className="error" role="alert" data-testid="item-fields-error">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status" data-testid="item-fields-notice">
          {notice}
        </p>
      )}
      <form onSubmit={save}>
        <div className="field-value-grid">
          {catalog.fields.map((field) => {
            const itemValue = item.fields?.find(
              (value) => value.fieldId === field.id,
            );
            if (!canWrite)
              return (
                <div className="field-value" key={field.id}>
                  <span>{field.name}</span>
                  <strong data-testid={`field-display-${field.id}`}>
                    {itemValue?.displayValue ?? "Not set"}
                  </strong>
                </div>
              );
            return (
              <div className="field" key={field.id}>
                <label htmlFor={`item-field-${field.id}`}>
                  {field.name}
                  {field.requiredOnTransition
                    ? " · required before transitions"
                    : ""}
                </label>
                <FieldInput
                  field={field}
                  value={draft[field.id]}
                  catalog={catalog}
                  disabled={pending}
                  onChange={(value) => {
                    setBaseVersion((v) => v ?? item.version);
                    setDraft((current) => ({ ...current, [field.id]: value }));
                  }}
                />
              </div>
            );
          })}
        </div>
        {canWrite && (
          <button
            className="button primary"
            disabled={pending}
            data-testid="save-custom-fields"
          >
            Save custom fields
          </button>
        )}
      </form>
    </section>
  );
}

function submittedValue(field: FieldDefinitionDto, value: unknown) {
  if (value === "" || value === null || value === undefined) return null;
  if (field.kind === "boolean") return value === true;
  if (field.kind === "decimal") return Number(value);
  return value;
}

function FieldInput({
  field,
  value,
  catalog,
  disabled,
  onChange,
}: {
  field: FieldDefinitionDto;
  value: unknown;
  catalog: FieldCatalogDto;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  const id = `item-field-${field.id}`;
  const common = { id, disabled, "data-testid": id };
  if (field.kind === "text")
    return (
      <textarea
        {...common}
        value={String(value ?? "")}
        maxLength={4000}
        rows={3}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  if (field.kind === "decimal")
    return (
      <input
        {...common}
        type="number"
        step="any"
        value={String(value ?? "")}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  if (field.kind === "date")
    return (
      <input
        {...common}
        type="date"
        value={String(value ?? "")}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  if (field.kind === "boolean")
    return (
      <select
        {...common}
        value={value === true ? "true" : value === false ? "false" : ""}
        onChange={(event) =>
          onChange(
            event.target.value === "" ? null : event.target.value === "true",
          )
        }
      >
        <option value="">Not set</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    );
  if (field.kind === "member")
    return (
      <select
        {...common}
        value={String(value ?? "")}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Not set</option>
        {catalog.members.map((member) => (
          <option key={member.id} value={member.id}>
            {member.displayName} · {member.kind}
          </option>
        ))}
      </select>
    );
  return (
    <select
      {...common}
      value={String(value ?? "")}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">Not set</option>
      {field.options.map((option) => (
        <option key={option.id} value={option.id}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
