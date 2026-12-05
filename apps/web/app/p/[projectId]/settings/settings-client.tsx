"use client";

import Link from "next/link";
import { useState } from "react";
import type {
  ProjectDto,
  StatusCategory,
  WorkflowAction,
  WorkflowDto,
  WorkflowRole,
} from "@nodera/contracts";

const roles: WorkflowRole[] = ["owner", "admin", "member", "agent"];
const entryFields = [
  ["entryTodoStatusId", "todo", "To-do entry"],
  ["entryActiveStatusId", "active", "Active entry"],
  ["entryReviewStatusId", "review", "Review entry"],
  ["entryDoneStatusId", "done", "Done entry"],
] as const;

type Command = (
  command: string,
  payload: Record<string, unknown>,
) => Promise<any>;

export function WorkflowSettingsClient({
  project,
  initialWorkflows,
  csrf,
  apiOrigin,
}: {
  project: ProjectDto;
  initialWorkflows: WorkflowDto[];
  csrf: string;
  apiOrigin: string;
}) {
  const [workflows, setWorkflows] = useState(initialWorkflows);
  const [selectedId, setSelectedId] = useState(
    initialWorkflows.find((workflow) => workflow.isDefault)?.id ??
      initialWorkflows[0]?.id ??
      "",
  );
  const [newName, setNewName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const selected = workflows.find((workflow) => workflow.id === selectedId);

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

  async function refresh(selectId?: string) {
    const next = await request(`/api/v1/projects/${project.id}/workflows`);
    setWorkflows(next);
    if (selectId) setSelectedId(selectId);
  }

  async function createWorkflow(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await runCommand("create_workflow", { name: newName });
      setNewName("");
      await refresh(result.data.id);
      setNotice(`Created workflow ${result.data.name}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Creation failed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <div className="toolbar">
        <Link className="item-key" href={`/p/${project.id}/tree`}>
          ← Back to work items
        </Link>
        {!project.permissions.canAdminister && (
          <span className="readonly">Read-only workflow settings</span>
        )}
      </div>
      {error && (
        <p className="error" role="alert" data-testid="workflow-settings-error">
          {error}
        </p>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      <section className="create-panel">
        <h2>Create a project workflow</h2>
        <form onSubmit={createWorkflow} className="inline-form">
          <div className="field">
            <label htmlFor="new-workflow-name">New workflow name</label>
            <input
              id="new-workflow-name"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              required
              maxLength={120}
              disabled={!project.permissions.canAdminister || pending}
            />
          </div>
          <button
            className="button primary"
            disabled={!project.permissions.canAdminister || pending}
          >
            Create workflow
          </button>
        </form>
      </section>
      {workflows.length > 0 && (
        <div className="field workflow-picker">
          <label htmlFor="workflow-selector">Workflow</label>
          <select
            id="workflow-selector"
            value={selectedId}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {workflows.map((workflow) => (
              <option key={workflow.id} value={workflow.id}>
                {workflow.name}
                {workflow.isDefault ? " (project default)" : ""}
              </option>
            ))}
          </select>
        </div>
      )}
      {selected ? (
        <WorkflowEditor
          key={selected.id}
          workflow={selected}
          canAdminister={project.permissions.canAdminister}
          runCommand={runCommand}
          refresh={refresh}
          setError={setError}
          setNotice={setNotice}
        />
      ) : (
        <p className="empty-state">Create a workflow to begin configuration.</p>
      )}
    </>
  );
}

function WorkflowEditor({
  workflow,
  canAdminister,
  runCommand,
  refresh,
  setError,
  setNotice,
}: {
  workflow: WorkflowDto;
  canAdminister: boolean;
  runCommand: Command;
  refresh: (selectId?: string) => Promise<void>;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [name, setName] = useState(workflow.name);
  const [entries, setEntries] = useState({
    entryTodoStatusId: workflow.entryTodoStatusId ?? "",
    entryActiveStatusId: workflow.entryActiveStatusId ?? "",
    entryReviewStatusId: workflow.entryReviewStatusId ?? "",
    entryDoneStatusId: workflow.entryDoneStatusId ?? "",
  });
  const [isDefault, setIsDefault] = useState(workflow.isDefault);
  const [executionEnabled, setExecutionEnabled] = useState(
    workflow.executionEnabled,
  );
  const [statusName, setStatusName] = useState("");
  const [category, setCategory] = useState<StatusCategory>("active");
  const [position, setPosition] = useState(100);
  const [fromStatusId, setFromStatusId] = useState(
    workflow.statuses[0]?.id ?? "",
  );
  const [toStatusId, setToStatusId] = useState(workflow.statuses[1]?.id ?? "");
  const [action, setAction] = useState<WorkflowAction | "">("");
  const [allowedRoles, setAllowedRoles] = useState<WorkflowRole[]>(roles);
  const [pending, setPending] = useState(false);
  const statusById = new Map(
    workflow.statuses.map((status) => [status.id, status]),
  );

  async function perform(operation: () => Promise<void>, fallback: string) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      setPending(false);
    }
  }

  async function saveSettings(event: React.FormEvent) {
    event.preventDefault();
    await perform(async () => {
      await runCommand("update_workflow", {
        workflowId: workflow.id,
        name,
        ...Object.fromEntries(
          Object.entries(entries).map(([key, value]) => [key, value || null]),
        ),
        isDefault,
        executionEnabled,
      });
      await refresh(workflow.id);
      setNotice(`Saved ${name}; workflow validation committed atomically.`);
    }, "Saving workflow settings failed.");
  }

  async function addStatus(event: React.FormEvent) {
    event.preventDefault();
    await perform(async () => {
      const result = await runCommand("create_workflow_status", {
        workflowId: workflow.id,
        name: statusName,
        category,
        position,
      });
      setStatusName("");
      setPosition((current) => current + 100);
      await refresh(workflow.id);
      setNotice(`Added ${result.data.name} to ${workflow.name}.`);
    }, "Adding the status failed.");
  }

  async function addTransition(event: React.FormEvent) {
    event.preventDefault();
    await perform(async () => {
      await runCommand("create_workflow_transition", {
        workflowId: workflow.id,
        fromStatusId,
        toStatusId,
        action: action || null,
        allowedRoles,
      });
      await refresh(workflow.id);
      setNotice("Added the directed transition and its role rules.");
    }, "Adding the transition failed.");
  }

  return (
    <div className="settings-grid">
      <section className="settings-panel">
        <h2>Workflow configuration</h2>
        <form onSubmit={saveSettings}>
          <div className="field">
            <label htmlFor="workflow-name">Workflow name</label>
            <input
              id="workflow-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              disabled={!canAdminister || pending}
            />
          </div>
          {entryFields.map(([field, categoryValue, label]) => (
            <div className="field" key={field}>
              <label htmlFor={field}>{label}</label>
              <select
                id={field}
                data-testid={`entry-${categoryValue}`}
                value={entries[field]}
                onChange={(event) =>
                  setEntries((current) => ({
                    ...current,
                    [field]: event.target.value,
                  }))
                }
                disabled={!canAdminister || pending}
              >
                <option value="">Not configured</option>
                {workflow.statuses
                  .filter((status) => status.category === categoryValue)
                  .map((status) => (
                    <option key={status.id} value={status.id}>
                      {status.name}
                    </option>
                  ))}
              </select>
            </div>
          ))}
          <label className="check-field">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(event) => setIsDefault(event.target.checked)}
              disabled={!canAdminister || pending || workflow.isDefault}
            />
            Project default workflow
          </label>
          <label className="check-field">
            <input
              type="checkbox"
              checked={executionEnabled}
              onChange={(event) => setExecutionEnabled(event.target.checked)}
              disabled={!canAdminister || pending}
            />
            Enable executable assignments (validates every required system edge)
          </label>
          <button
            className="button primary"
            disabled={!canAdminister || pending}
          >
            Save workflow settings
          </button>
        </form>
      </section>

      <section className="settings-panel">
        <h2>Statuses</h2>
        <ul className="configuration-list" data-testid="workflow-status-list">
          {workflow.statuses.map((status) => (
            <li key={status.id}>
              <strong>{status.name}</strong>
              <span>
                {status.category} · position {status.position}
              </span>
            </li>
          ))}
        </ul>
        <form onSubmit={addStatus}>
          <div className="field">
            <label htmlFor="status-name">Status name</label>
            <input
              id="status-name"
              value={statusName}
              onChange={(event) => setStatusName(event.target.value)}
              required
              disabled={!canAdminister || pending}
            />
          </div>
          <div className="field">
            <label htmlFor="status-category">Status category</label>
            <select
              id="status-category"
              value={category}
              onChange={(event) =>
                setCategory(event.target.value as StatusCategory)
              }
              disabled={!canAdminister || pending}
            >
              <option value="todo">todo</option>
              <option value="active">active</option>
              <option value="review">review</option>
              <option value="done">done</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="status-position">Status position</label>
            <input
              id="status-position"
              type="number"
              min={0}
              value={position}
              onChange={(event) => setPosition(Number(event.target.value))}
              required
              disabled={!canAdminister || pending}
            />
          </div>
          <button className="button" disabled={!canAdminister || pending}>
            Add status
          </button>
        </form>
      </section>

      <section className="settings-panel settings-wide">
        <h2>Directed transitions</h2>
        <ul className="configuration-list transition-config-list">
          {workflow.transitions.map((transition) => (
            <li key={transition.id}>
              <strong>
                {statusById.get(transition.fromStatusId)?.name} →{" "}
                {statusById.get(transition.toStatusId)?.name}
              </strong>
              <span>
                {transition.action ?? "ordinary"} · roles:{" "}
                {transition.allowedRoles.join(", ")}
              </span>
            </li>
          ))}
        </ul>
        <form onSubmit={addTransition} className="transition-form">
          <div className="field">
            <label htmlFor="from-status">From status</label>
            <select
              id="from-status"
              value={fromStatusId}
              onChange={(event) => setFromStatusId(event.target.value)}
              required
              disabled={!canAdminister || pending}
            >
              <option value="">Choose a source</option>
              {workflow.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="to-status">To status</label>
            <select
              id="to-status"
              value={toStatusId}
              onChange={(event) => setToStatusId(event.target.value)}
              required
              disabled={!canAdminister || pending}
            >
              <option value="">Choose a destination</option>
              {workflow.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="system-action">System action</label>
            <select
              id="system-action"
              value={action}
              onChange={(event) =>
                setAction(event.target.value as WorkflowAction | "")
              }
              disabled={!canAdminister || pending}
            >
              <option value="">Ordinary transition</option>
              <option value="start">start</option>
              <option value="submit">submit</option>
              <option value="accept">accept</option>
              <option value="requestChanges">requestChanges</option>
              <option value="reopen">reopen</option>
            </select>
          </div>
          <fieldset disabled={!canAdminister || pending}>
            <legend>Allowed project roles</legend>
            <div className="role-options">
              {roles.map((role) => (
                <label className="check-field" key={role}>
                  <input
                    type="checkbox"
                    checked={allowedRoles.includes(role)}
                    onChange={(event) =>
                      setAllowedRoles((current) =>
                        event.target.checked
                          ? [...current, role]
                          : current.filter((candidate) => candidate !== role),
                      )
                    }
                  />
                  {role}
                </label>
              ))}
            </div>
          </fieldset>
          <button
            className="button"
            disabled={
              !canAdminister ||
              pending ||
              !fromStatusId ||
              !toStatusId ||
              allowedRoles.length === 0
            }
          >
            Add transition
          </button>
        </form>
      </section>
    </div>
  );
}
