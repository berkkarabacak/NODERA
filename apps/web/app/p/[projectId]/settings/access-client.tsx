"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { MemberDto, ProjectDto } from "@nodera/contracts";
import { Bot, Plug, UserPlus } from "lucide-react";
import { AgentSetup } from "./agent-setup";

type Dialog =
  | { action: "person" | "agent"; member?: undefined }
  | { action: "edit" | "remove" | "rotate"; member: MemberDto }
  | { action: "setup"; member: MemberDto; token: string };

const roles = {
  viewer: "Viewer",
  member: "Member",
  admin: "Project admin",
  owner: "Workspace owner",
};
const accessLevels = {
  read: ["work:read"],
  write: ["work:read", "work:write"],
  restructure: ["work:read", "work:write", "work:restructure"],
};
type Access = keyof typeof accessLevels;
type Credential = { member: MemberDto; token: string };

function level(member: MemberDto): Access {
  if (member.scopes.includes("work:restructure")) return "restructure";
  return member.scopes.includes("work:write") ? "write" : "read";
}

function accessLabel(member: MemberDto) {
  if (member.kind === "human")
    return roles[member.role as keyof typeof roles] ?? member.role;
  return {
    read: "Read only",
    write: "Read and write",
    restructure: "Read, write and restructure",
  }[level(member)];
}

function Avatar({ member }: { member: MemberDto }) {
  if (member.kind === "agent")
    return (
      <span className="avatar agent-avatar" aria-hidden="true">
        <Bot size={20} />
      </span>
    );
  return (
    <span className="avatar" aria-hidden="true">
      {member.displayName
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0])
        .join("")
        .toUpperCase()}
    </span>
  );
}

function dialogTitle(dialog: Dialog) {
  switch (dialog.action) {
    case "person":
      return "Add person";
    case "agent":
      return "Connect an agent";
    case "edit":
      return "Edit access for " + dialog.member.displayName;
    case "remove":
      return (
        (dialog.member.kind === "agent" ? "Revoke access for " : "Remove ") +
        dialog.member.displayName +
        "?"
      );
    case "rotate":
      return "Rotate token for " + dialog.member.displayName + "?";
    case "setup":
      return "Connect " + dialog.member.displayName;
  }
}

export function AccessClient({
  project,
  initialMembers,
  apiOrigin,
  csrf,
  actorId,
  issuer,
}: {
  project: ProjectDto;
  initialMembers: MemberDto[];
  apiOrigin: string;
  csrf: string;
  actorId: string;
  issuer: string;
}) {
  const [members, setMembers] = useState(initialMembers);
  const [dialog, setDialog] = useState<Dialog>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  const canEdit = project.permissions.canAdminister;
  const base = apiOrigin + "/api/v1/projects/" + project.id;
  const people = members.filter((member) => member.kind === "human");
  const agents = members.filter((member) => member.kind === "agent");
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { displayName } of members) {
    if (seen.has(displayName)) duplicates.add(displayName);
    seen.add(displayName);
  }

  useEffect(() => {
    if (dialog) modal.current?.showModal();
  }, [dialog]);

  function open(next?: Dialog) {
    setError("");
    if (next) setNotice("");
    setDialog(next);
  }

  async function request<T>(
    path: string,
    body?: unknown,
    method = "POST",
  ): Promise<T> {
    const response = await fetch(base + path, {
      method,
      credentials: "include",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result)
      throw new Error(
        result?.error?.message ??
          "Could not confirm this change. Reload to check access.",
      );
    return result;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dialog || pending || dialog.action === "setup") return;
    const inputs = new FormData(event.currentTarget);
    const { action, member } = dialog;
    const displayName = inputs.get("displayName");
    const scopes = accessLevels[inputs.get("level") as Access];
    setPending(true);
    setError("");
    try {
      if (action === "agent" || action === "rotate") {
        const result = !member
          ? await request<Credential>("/agents", { displayName, scopes })
          : await request<Credential>(
              "/agents/" + member.principalId + "/rotate",
            );
        if (action === "agent")
          setMembers((current) => [...current, result.member]);
        open({ action: "setup", ...result });
        return;
      }
      if (action === "person") {
        const added = await request<MemberDto>("/people", {
          displayName,
          subject: inputs.get("subject"),
          role: inputs.get("role"),
        });
        setMembers((current) => [...current, added]);
        setNotice(added.displayName + " now has project access.");
      } else if (action === "edit") {
        const saved = await request<MemberDto>("/members", {
          principalId: member.principalId,
          role: member.kind === "agent" ? "agent" : inputs.get("role"),
          scopes: scopes ?? [],
          expected: { id: member.id, role: member.role, scopes: member.scopes },
        });
        setMembers((current) =>
          current.map((item) => (item.id === member.id ? saved : item)),
        );
        setNotice("Saved access for " + saved.displayName + ".");
      } else if (action === "remove") {
        await request("/members/" + member.principalId, undefined, "DELETE");
        setMembers((current) =>
          current.filter((item) => item.id !== member.id),
        );
        setNotice(member.displayName + " no longer has project access.");
      }
      open();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not update project access.",
      );
    } finally {
      setPending(false);
    }
  }

  function row(member: MemberDto) {
    const self = member.principalId === actorId;
    const editable = canEdit && member.role !== "owner" && !self;
    return (
      <li key={member.id} data-testid={"member-" + member.principalId}>
        <div className="member-name">
          <Avatar member={member} />
          <div>
            <strong>{member.displayName}</strong>
            {self && <span className="help"> (you)</span>}
            <small title={member.principalId}>
              {member.kind === "human"
                ? member.role === "owner"
                  ? "All workspace projects"
                  : "Project access"
                : member.canRotateToken
                  ? "Project token"
                  : "OAuth client"}
              {duplicates.has(member.displayName) &&
                " · " + member.principalId.slice(-8)}
            </small>
          </div>
        </div>
        <span className="member-level">{accessLabel(member)}</span>
        {editable && (
          <div className="row-actions">
            <button
              className="button small"
              onClick={() => open({ action: "edit", member })}
            >
              Edit access
            </button>
            {member.canRotateToken && (
              <button
                className="button small"
                onClick={() => open({ action: "rotate", member })}
              >
                Rotate token
              </button>
            )}
            <button
              className="button small remove-member"
              onClick={() => open({ action: "remove", member })}
            >
              {member.kind === "agent" ? "Revoke" : "Remove"}
            </button>
          </div>
        )}
      </li>
    );
  }

  const isAgent =
    dialog?.action === "agent" || dialog?.member?.kind === "agent";
  const removing = dialog?.action === "remove";
  const rotating = dialog?.action === "rotate";
  return (
    <div className="access-settings">
      {!canEdit && (
        <p className="help">
          Only project admins and workspace owners can change access.
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <section aria-labelledby="people-heading">
        <div className="member-header">
          <h2 id="people-heading">
            People <span>{people.length}</span>
          </h2>
          {canEdit && (
            <button
              className="button small"
              onClick={() => open({ action: "person" })}
            >
              <UserPlus size={15} aria-hidden="true" /> Add person
            </button>
          )}
        </div>
        <ul className="member-list">{people.map(row)}</ul>
      </section>
      <section aria-labelledby="agents-heading">
        <div className="member-header">
          <h2 id="agents-heading">
            External agents <span>{agents.length}</span>
          </h2>
          {canEdit && (
            <button
              className="button small primary"
              onClick={() => open({ action: "agent" })}
            >
              <Plug size={15} aria-hidden="true" /> Connect agent
            </button>
          )}
        </div>
        {agents.length ? (
          <ul className="member-list">{agents.map(row)}</ul>
        ) : (
          <div className="no-agents">
            <strong>No agents connected</strong>
            <p>
              Connect an MCP client to read or update work in this project. Each
              agent gets its own identity and permissions.
            </p>
          </div>
        )}
      </section>
      {dialog && (
        <dialog
          className="access-dialog"
          key={dialog.action}
          ref={modal}
          aria-labelledby="access-dialog-title"
          onCancel={(event) => {
            event.preventDefault();
            if (!pending) open();
          }}
        >
          <h2 id="access-dialog-title">{dialogTitle(dialog)}</h2>
          {dialog.action === "setup" ? (
            <AgentSetup
              token={dialog.token}
              projectId={project.id}
              endpoint={apiOrigin + "/mcp"}
              close={() => open()}
            />
          ) : (
            <form onSubmit={submit}>
              {removing ? (
                <p>
                  Access to {project.name} ends immediately. Active claims and
                  assignments will be released. Previous activity will stay in
                  the project history.
                </p>
              ) : rotating ? (
                <p>
                  The current token will stop working immediately. Update the
                  MCP client with the replacement token to reconnect.
                </p>
              ) : (
                <>
                  {!dialog.member && (
                    <div className="field">
                      <label htmlFor="access-name">
                        {isAgent ? "Agent name" : "Display name"}
                      </label>
                      <input
                        name="displayName"
                        id="access-name"
                        maxLength={120}
                        required
                        placeholder={isAgent ? "Release planner" : "Alex Chen"}
                      />
                    </div>
                  )}
                  {dialog.action === "person" && (
                    <div className="field">
                      <label htmlFor="access-subject">
                        OpenID Connect subject
                      </label>
                      <input
                        name="subject"
                        id="access-subject"
                        required
                        maxLength={255}
                        autoComplete="off"
                        aria-describedby="subject-help"
                      />
                      <small id="subject-help">
                        Enter the exact <code>sub</code> value from {issuer}.
                        Existing accounts keep their display name.
                      </small>
                    </div>
                  )}
                  {isAgent ? (
                    <div className="field">
                      <label htmlFor="access-level">Agent permissions</label>
                      <select
                        id="access-level"
                        name="level"
                        defaultValue={
                          dialog.member ? level(dialog.member) : "read"
                        }
                      >
                        <option value="read">Read only</option>
                        <option value="write">Read and write</option>
                        <option value="restructure">
                          Read, write and restructure
                        </option>
                      </select>
                      <small>
                        Write allows claims, edits, comments and results.
                        Restructure also allows removing a grouping level.
                      </small>
                    </div>
                  ) : (
                    <div className="field">
                      <label htmlFor="access-role">Project role</label>
                      <select
                        id="access-role"
                        name="role"
                        defaultValue={dialog.member?.role ?? "member"}
                      >
                        <option value="viewer">Viewer</option>
                        <option value="member">Member</option>
                        <option value="admin">Project admin</option>
                      </select>
                      <small>
                        Viewers can read. Members can edit work. Admins can also
                        change project settings and manage access.
                      </small>
                    </div>
                  )}
                  {dialog.action === "edit" && (
                    <small className="help">
                      Removing write access releases active claims and
                      assignments.
                    </small>
                  )}
                </>
              )}
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <div className="member-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => open()}
                  disabled={pending}
                >
                  Cancel
                </button>
                <button
                  className={"button " + (removing ? "destructive" : "primary")}
                  disabled={pending}
                >
                  {pending
                    ? "Saving…"
                    : removing
                      ? isAgent
                        ? "Revoke access"
                        : "Remove person"
                      : rotating
                        ? "Rotate token"
                        : dialog.action === "edit"
                          ? "Save access"
                          : isAgent
                            ? "Create token"
                            : "Add person"}
                </button>
              </div>
            </form>
          )}
        </dialog>
      )}
    </div>
  );
}
