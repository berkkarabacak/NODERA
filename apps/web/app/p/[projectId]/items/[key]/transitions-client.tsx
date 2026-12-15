"use client";

import { useState } from "react";
import type { ItemTransitionDto, WorkItemDto } from "@nodera/contracts";

const labels = {
  start: "Start work",
  requestChanges: "Request changes",
  accept: "Accept result",
  submit: "Submit for review",
  reopen: "Reopen",
};

const reasons: Record<string, string> = {
  ARCHIVE_STATE_CONFLICT: "Archived items are read-only.",
  TRANSITION_NOT_ALLOWED: "No direct transition.",
  REVIEW_REQUIRED: "Report a result first.",
  CLAIM_CONFLICT: "Claimed by someone else.",
  FORBIDDEN: "Your role cannot make this change.",
  REQUIRED_FIELD_MISSING: "Complete the required fields.",
  DEPENDENCY_BLOCKED: "Resolve blockers first.",
};

export function ItemTransitionsClient({
  projectId,
  item,
  transitions,
  onItemChange,
  onTransitionsChange,
  csrf,
  apiOrigin,
}: {
  projectId: string;
  item: WorkItemDto;
  transitions: ItemTransitionDto[];
  onItemChange: (item: WorkItemDto) => void;
  onTransitionsChange: (transitions: ItemTransitionDto[]) => void;
  csrf: string;
  apiOrigin: string;
}) {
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

  async function refreshChoices() {
    const result = await request(
      `/api/v1/projects/${projectId}/items/${item.id}/transitions`,
    );
    onTransitionsChange(result.transitions);
  }

  async function transition(choice: ItemTransitionDto) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await request(
        `/api/v1/projects/${projectId}/commands/transition_item`,
        {
          method: "POST",
          body: JSON.stringify({
            itemId: item.id,
            toStatusId: choice.status.id,
            expectedVersion: item.version,
            idempotencyKey: crypto.randomUUID(),
          }),
        },
      );
      onItemChange(result.data);
      await refreshChoices();
      setNotice(
        `${result.data.key} moved from ${item.status} to ${result.data.status}.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Transition failed.");
      await refreshChoices().catch(() => undefined);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="item-transitions" aria-labelledby="transitions-heading">
      <dl className="detail-grid transition-current">
        <dt>Current status</dt>
        <dd>
          <span
            className={"status " + item.statusCategory}
            data-testid="item-detail-status"
          >
            {item.status}
          </span>
        </dd>
        <dt>Version</dt>
        <dd data-testid="item-detail-version">{item.version}</dd>
      </dl>
      <h2 id="transitions-heading">Change status</h2>
      {error && (
        <p className="error" role="alert" data-testid="transition-error">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      <div className="transition-options">
        {transitions.map((choice) => (
          <div className="transition-choice" key={choice.status.id}>
            <div>
              <strong>
                {choice.action ? labels[choice.action] : choice.status.name}
              </strong>
              {choice.reasonCode && (
                <details className="help">
                  <summary>
                    {reasons[choice.reasonCode] ?? "This move is unavailable."}
                  </summary>
                  <code
                    className="reason-code"
                    data-testid={`transition-reason-${choice.status.id}`}
                  >
                    {choice.reasonCode}
                  </code>
                </details>
              )}
            </div>
            <button
              className="button small"
              disabled={!choice.allowed || pending}
              onClick={() => transition(choice)}
              data-testid={`transition-${choice.status.id}`}
            >
              Move to {choice.status.name}
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
