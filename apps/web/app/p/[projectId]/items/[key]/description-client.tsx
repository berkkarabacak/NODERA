"use client";

import { useState } from "react";
import type { WorkItemDto } from "@nodera/contracts";
import { SafeMarkdown } from "./safe-markdown";

export function ItemDescriptionClient({
  projectId,
  item,
  canWrite,
  csrf,
  apiOrigin,
  onSaved,
}: {
  projectId: string;
  item: WorkItemDto;
  canWrite: boolean;
  csrf: string;
  apiOrigin: string;
  onSaved: (item: WorkItemDto) => void;
}) {
  const [draft, setDraft] = useState(item.description);
  const [baseVersion, setBaseVersion] = useState(item.version);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState<{
    payload: string;
    idempotencyKey: string;
  } | null>(null);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const payload = JSON.stringify({
      itemId: item.id,
      description: draft,
      expectedVersion: baseVersion,
    });
    const currentAttempt =
      attempt?.payload === payload
        ? attempt
        : { payload, idempotencyKey: crypto.randomUUID() };
    setAttempt(currentAttempt);
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(
        `${apiOrigin}/api/v1/projects/${projectId}/commands/update_item`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrf,
          },
          body: JSON.stringify({
            ...JSON.parse(payload),
            idempotencyKey: currentAttempt.idempotencyKey,
          }),
        },
      );
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          result.error?.message ?? "Saving the description failed.",
        );
      setDraft(result.data.description);
      setEditing(false);
      setAttempt(null);
      setNotice(`Saved the description for ${result.data.key}.`);
      onSaved(result.data);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Saving the description failed.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="item-description" aria-labelledby="description-heading">
      <div className="toolbar">
        <h2 id="description-heading">Description</h2>
        {canWrite && !editing && (
          <button
            className="button small"
            onClick={() => {
              setBaseVersion(item.version);
              setDraft(item.description);
              setEditing(true);
              setError("");
              setNotice("");
            }}
            data-testid="edit-description"
          >
            Edit description
          </button>
        )}
      </div>
      {error && (
        <p className="error" role="alert" data-testid="description-error">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status" data-testid="description-notice">
          {notice}
        </p>
      )}
      {editing ? (
        <form onSubmit={save}>
          <div className="field">
            <label htmlFor="item-description">Markdown description</label>
            <textarea
              id="item-description"
              data-testid="item-description-input"
              rows={7}
              value={draft}
              maxLength={65_536}
              onChange={(event) => setDraft(event.target.value)}
            />
            <span className="help">
              Maximum 64 KiB UTF-8. HTML is not rendered.
            </span>
          </div>
          <div className="actions">
            <button
              className="button primary"
              disabled={pending}
              data-testid="save-description"
            >
              Save description
            </button>
            <button
              type="button"
              className="button"
              disabled={pending}
              onClick={() => {
                setEditing(false);
                setAttempt(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : item.description ? (
        <SafeMarkdown body={item.description} testId="item-description" />
      ) : (
        <p className="help" data-testid="item-description-empty">
          No description has been added.
        </p>
      )}
    </section>
  );
}
