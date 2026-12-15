"use client";

import { useCallback, useEffect, useState } from "react";
import type { ActivityDto, ActorDto, CommentDto } from "@nodera/contracts";
import { SafeMarkdown } from "./safe-markdown";

type Attempt = { payload: string; idempotencyKey: string };

type Request = (path: string, options?: RequestInit) => Promise<any>;

export function ItemCollaborationClient({
  projectId,
  itemId,
  initialComments,
  initialActivity,
  members,
  actorId,
  canWrite,
  canAdminister,
  refreshSignal,
  csrf,
  apiOrigin,
}: {
  projectId: string;
  itemId: string;
  initialComments: CommentDto[];
  initialActivity: ActivityDto[];
  members: ActorDto[];
  actorId: string;
  canWrite: boolean;
  canAdminister: boolean;
  refreshSignal: number;
  csrf: string;
  apiOrigin: string;
}) {
  const [comments, setComments] = useState(initialComments);
  const [activity, setActivity] = useState(initialActivity);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editBody, setEditBody] = useState("");
  const [editMentions, setEditMentions] = useState<string[]>([]);
  const [editAttempt, setEditAttempt] = useState<Attempt | null>(null);
  const [moderating, setModerating] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [moderationAttempt, setModerationAttempt] = useState<Attempt | null>(
    null,
  );

  const request: Request = useCallback(
    async (path, options) => {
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
      if (!response.ok)
        throw new Error(body.error?.message ?? "The request failed.");
      return body;
    },
    [apiOrigin, csrf],
  );

  const refresh = useCallback(async () => {
    const result = await request(
      `/api/v1/projects/${projectId}/items/${itemId}/collaboration`,
    );
    setComments(result.comments);
    setActivity(result.activity);
  }, [itemId, projectId, request]);

  useEffect(() => {
    if (refreshSignal > 0)
      refresh().catch((cause) =>
        setError(
          cause instanceof Error
            ? cause.message
            : "Refreshing activity failed.",
        ),
      );
  }, [refresh, refreshSignal]);

  async function addComment(
    parentCommentId: string | null,
    body: string,
    mentions: string[],
    idempotencyKey: string,
  ) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await request(
        `/api/v1/projects/${projectId}/commands/add_comment`,
        {
          method: "POST",
          body: JSON.stringify({
            itemId,
            parentCommentId,
            body,
            mentions,
            idempotencyKey,
          }),
        },
      );
      await refresh();
      setReplyingTo(null);
      setNotice(`Added comment ${result.data.id}.`);
    } finally {
      setPending(false);
    }
  }

  function beginEdit(comment: CommentDto) {
    setEditing(comment.id);
    setEditBody(comment.body ?? "");
    setEditMentions(comment.mentions.map((member) => member.id));
    setEditAttempt(null);
    setModerating(null);
    setError("");
    setNotice("");
  }

  async function saveEdit(event: React.FormEvent, comment: CommentDto) {
    event.preventDefault();
    const payload = JSON.stringify({
      itemId,
      commentId: comment.id,
      body: editBody,
      mentions: [...editMentions].sort(),
      expectedVersion: comment.version,
    });
    const attempt =
      editAttempt?.payload === payload
        ? editAttempt
        : { payload, idempotencyKey: crypto.randomUUID() };
    setEditAttempt(attempt);
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await request(
        `/api/v1/projects/${projectId}/commands/update_comment`,
        {
          method: "POST",
          body: JSON.stringify({
            ...JSON.parse(payload),
            idempotencyKey: attempt.idempotencyKey,
          }),
        },
      );
      await refresh();
      setEditing(null);
      setEditAttempt(null);
      setNotice(
        `Saved comment ${result.data.id} at version ${result.data.version}.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Editing failed.");
    } finally {
      setPending(false);
    }
  }

  async function moderate(event: React.FormEvent, comment: CommentDto) {
    event.preventDefault();
    const payload = JSON.stringify({
      itemId,
      commentId: comment.id,
      expectedVersion: comment.version,
      reason,
    });
    const attempt =
      moderationAttempt?.payload === payload
        ? moderationAttempt
        : { payload, idempotencyKey: crypto.randomUUID() };
    setModerationAttempt(attempt);
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await request(
        `/api/v1/projects/${projectId}/commands/moderate_comment`,
        {
          method: "POST",
          body: JSON.stringify({
            ...JSON.parse(payload),
            idempotencyKey: attempt.idempotencyKey,
          }),
        },
      );
      await refresh();
      setModerating(null);
      setModerationAttempt(null);
      setReason("");
      setNotice(
        `Moderated comment ${result.data.id}; its tombstone is retained.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Moderation failed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <section className="item-transitions" aria-labelledby="comments-heading">
        <h2 id="comments-heading">Comments</h2>
        <p className="help">
          Markdown and HTTPS links are supported. Raw HTML is never rendered.
          Replies stay attached to this item across hierarchy moves.
        </p>
        {error && (
          <p className="error" role="alert" data-testid="comment-error">
            {error}
          </p>
        )}
        {notice && (
          <p className="notice" role="status" data-testid="comment-notice">
            {notice}
          </p>
        )}
        {canWrite ? (
          <CommentComposer
            parentCommentId={null}
            members={members}
            disabled={pending}
            onSubmit={(body, mentions, key) =>
              addComment(null, body, mentions, key)
            }
          />
        ) : (
          <p className="help">You have read-only access to this discussion.</p>
        )}
        <div className="comment-list" data-testid="comment-list">
          {comments.length === 0 && <p className="help">No comments yet.</p>}
          {comments.map((comment) => (
            <article
              className={`comment-card${comment.parentId ? " comment-reply" : ""}`}
              key={comment.id}
              data-testid={`comment-${comment.id}`}
              data-comment-id={comment.id}
              data-parent-id={comment.parentId ?? ""}
            >
              <div className="comment-meta">
                <strong>{comment.author.displayName}</strong>
                <span>{comment.author.kind}</span>
                <time dateTime={comment.createdAt}>
                  {timestamp(comment.createdAt)}
                </time>
                <span data-testid={`comment-version-${comment.id}`}>
                  Version {comment.version}
                </span>
              </div>
              {comment.parentId && (
                <p className="help">Reply to comment {comment.parentId}</p>
              )}
              {comment.removedAt ? (
                <div className="comment-tombstone">
                  <strong>Comment removed by a moderator.</strong>
                  <p>{comment.removalReason}</p>
                  <span className="help">
                    Moderated by{" "}
                    {comment.removedBy?.displayName ?? "Unknown actor"}
                  </span>
                </div>
              ) : editing === comment.id ? (
                <form onSubmit={(event) => saveEdit(event, comment)}>
                  <div className="field">
                    <label htmlFor={`edit-comment-${comment.id}`}>
                      Edit Markdown comment
                    </label>
                    <textarea
                      id={`edit-comment-${comment.id}`}
                      data-testid={`edit-comment-body-${comment.id}`}
                      rows={5}
                      value={editBody}
                      onChange={(event) => setEditBody(event.target.value)}
                    />
                  </div>
                  <MentionSelect
                    id={`edit-comment-mentions-${comment.id}`}
                    members={members}
                    selected={editMentions}
                    onChange={setEditMentions}
                  />
                  <div className="actions">
                    <button
                      className="button primary small"
                      disabled={pending}
                      data-testid={`save-comment-${comment.id}`}
                    >
                      Save comment
                    </button>
                    <button
                      type="button"
                      className="button small"
                      disabled={pending}
                      onClick={() => setEditing(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <SafeMarkdown
                  body={comment.body ?? ""}
                  testId={`comment-body-${comment.id}`}
                />
              )}
              {comment.mentions.length > 0 && (
                <p
                  className="comment-mentions"
                  data-testid={`comment-mentions-${comment.id}`}
                >
                  Mentioned:{" "}
                  {comment.mentions
                    .map((member) => member.displayName)
                    .join(", ")}
                </p>
              )}
              {comment.editedAt && !comment.removedAt && (
                <p className="help">
                  Edited at {comment.editedAt}; prior revisions are retained.
                </p>
              )}
              <div className="actions">
                {canWrite && !comment.removedAt && (
                  <button
                    className="button small"
                    disabled={pending}
                    onClick={() => {
                      setReplyingTo(comment.id);
                      setEditing(null);
                      setModerating(null);
                    }}
                    data-testid={`reply-comment-${comment.id}`}
                  >
                    Reply
                  </button>
                )}
                {canWrite &&
                  comment.author.id === actorId &&
                  !comment.removedAt && (
                    <button
                      className="button small"
                      disabled={pending}
                      onClick={() => beginEdit(comment)}
                      data-testid={`edit-comment-${comment.id}`}
                    >
                      Edit own comment
                    </button>
                  )}
                {canAdminister && !comment.removedAt && (
                  <button
                    className="button small"
                    disabled={pending}
                    onClick={() => {
                      setModerating(comment.id);
                      setReason("");
                      setModerationAttempt(null);
                      setEditing(null);
                    }}
                    data-testid={`moderate-comment-${comment.id}`}
                  >
                    Moderate
                  </button>
                )}
              </div>
              {replyingTo === comment.id && (
                <CommentComposer
                  parentCommentId={comment.id}
                  members={members}
                  disabled={pending}
                  onSubmit={(body, mentions, key) =>
                    addComment(comment.id, body, mentions, key)
                  }
                />
              )}
              {moderating === comment.id && (
                <form
                  className="moderation-form"
                  onSubmit={(event) => moderate(event, comment)}
                >
                  <div className="field">
                    <label htmlFor={`moderation-reason-${comment.id}`}>
                      Moderation reason
                    </label>
                    <input
                      id={`moderation-reason-${comment.id}`}
                      data-testid={`moderation-reason-${comment.id}`}
                      value={reason}
                      maxLength={2000}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </div>
                  <button
                    className="button small"
                    disabled={pending || !reason.trim()}
                    data-testid={`confirm-moderation-${comment.id}`}
                  >
                    Confirm moderation
                  </button>
                </form>
              )}
            </article>
          ))}
        </div>
      </section>
      <section className="item-transitions" aria-labelledby="activity-heading">
        <h2 id="activity-heading">Chronological activity</h2>
        <ol className="activity-list" data-testid="activity-list">
          {activity.map((event) => (
            <li
              key={event.sequence}
              data-operation={event.operation}
              data-sequence={event.sequence}
            >
              <span className="activity-sequence">#{event.sequence}</span>
              <div>
                <strong>{event.actor.displayName}</strong>{" "}
                {activityDescription(event)}
                <div>
                  <time dateTime={event.createdAt}>
                    {timestamp(event.createdAt)}
                  </time>
                </div>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

function CommentComposer({
  parentCommentId,
  members,
  disabled,
  onSubmit,
}: {
  parentCommentId: string | null;
  members: ActorDto[];
  disabled: boolean;
  onSubmit: (
    body: string,
    mentions: string[],
    idempotencyKey: string,
  ) => Promise<void>;
}) {
  const [body, setBody] = useState("");
  const [mentions, setMentions] = useState<string[]>([]);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [error, setError] = useState("");
  const prefix = parentCommentId ? `reply-${parentCommentId}` : "new-comment";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const payload = JSON.stringify({
      parentCommentId,
      body,
      mentions: [...mentions].sort(),
    });
    const currentAttempt =
      attempt?.payload === payload
        ? attempt
        : { payload, idempotencyKey: crypto.randomUUID() };
    setAttempt(currentAttempt);
    setError("");
    try {
      await onSubmit(body, mentions, currentAttempt.idempotencyKey);
      setBody("");
      setMentions([]);
      setAttempt(null);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `${cause.message} Retry the unchanged draft to reuse its submission key.`
          : "Submission failed. Retry the unchanged draft.",
      );
    }
  }

  return (
    <form className="comment-composer" onSubmit={submit}>
      {error && (
        <p className="error" role="alert" data-testid={`${prefix}-error`}>
          {error}
        </p>
      )}
      <div className="field">
        <label htmlFor={`${prefix}-body`}>
          {parentCommentId ? "Reply in Markdown" : "New comment in Markdown"}
        </label>
        <textarea
          id={`${prefix}-body`}
          data-testid={`${prefix}-body`}
          rows={5}
          maxLength={65_536}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </div>
      <MentionSelect
        id={`${prefix}-mentions`}
        members={members}
        selected={mentions}
        onChange={setMentions}
      />
      <button
        className="button primary"
        disabled={disabled || !body.trim()}
        data-testid={parentCommentId ? "add-reply" : "add-comment"}
      >
        {parentCommentId ? "Add reply" : "Add comment"}
      </button>
    </form>
  );
}

function MentionSelect({
  id,
  members,
  selected,
  onChange,
}: {
  id: string;
  members: ActorDto[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>Mention project members</label>
      <select
        id={id}
        data-testid={id}
        multiple
        size={Math.min(4, Math.max(2, members.length))}
        value={selected}
        onChange={(event) =>
          onChange(
            Array.from(event.target.selectedOptions, (option) => option.value),
          )
        }
      >
        {members.map((member) => (
          <option key={member.id} value={member.id}>
            {member.displayName} · {member.kind}
          </option>
        ))}
      </select>
      <span className="help">
        Optional; select one or more current project members.
      </span>
    </div>
  );
}

function timestamp(date: string) {
  return (
    new Date(date).toLocaleString("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }) + " UTC"
  );
}

function activityDescription(event: ActivityDto): string {
  const data =
    typeof event.data === "object" && event.data !== null
      ? (event.data as Record<string, any>)
      : {};
  if (event.operation === "create_item") return "created this item";
  if (event.operation === "update_item")
    return data.description?.changed
      ? "updated the item description or metadata"
      : "updated item details or custom fields";
  if (event.operation === "transition_item")
    return `changed status from ${data.before?.status ?? "unknown"} to ${data.after?.status ?? "unknown"}`;
  if (event.operation === "move_item")
    return "moved this item in the hierarchy";
  if (event.operation === "add_comment") return "added a comment";
  if (event.operation === "update_comment") return "edited a comment";
  if (event.operation === "moderate_comment")
    return `moderated a comment: ${data.reason ?? "reason recorded"}`;
  if (event.operation === "claim_work") return "claimed this item";
  if (event.operation === "release_claim") return "released the claim";
  if (event.operation === "report_result") return "reported a result";
  if (event.operation === "assign_item") return "changed the assignee";
  if (event.operation === "add_dependency") return "added a blocker";
  if (event.operation === "remove_dependency") return "removed a blocker";
  return event.operation.replaceAll("_", " ");
}
