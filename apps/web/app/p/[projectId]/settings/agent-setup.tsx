"use client";

import { useState } from "react";

export function AgentSetup({
  endpoint,
  projectId,
  token,
  close,
}: {
  endpoint: string;
  projectId: string;
  token: string;
  close: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [message, setMessage] = useState("");
  const [fallback, setFallback] = useState("");

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFallback("");
      setMessage(label + " copied.");
    } catch {
      setFallback(text);
      setMessage("Copy the selected text below. Keep it private.");
    }
  }

  function copyConfig() {
    const config = {
      mcpServers: {
        nodera: {
          type: "http",
          url: endpoint,
          headers: { Authorization: "Bearer " + token },
        },
      },
    };
    return copy(JSON.stringify(config, null, 2), "MCP configuration");
  }

  return (
    <>
      <p>
        Use Streamable HTTP with bearer authentication. Save this token now.
        After you close this window, you’ll need to rotate the token to get a
        new one.
      </p>
      <div className="field">
        <label htmlFor="mcp-endpoint">MCP endpoint</label>
        <input
          id="mcp-endpoint"
          readOnly
          value={endpoint}
          onFocus={(event) => event.target.select()}
        />
      </div>
      <div className="field">
        <label htmlFor="mcp-token">Agent token</label>
        <div className="token-actions">
          <input
            id="mcp-token"
            type={revealed ? "text" : "password"}
            readOnly
            autoComplete="off"
            value={token}
            onFocus={(event) => event.target.select()}
          />
          <button
            className="button small"
            type="button"
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? "Hide" : "Show"}
          </button>
          <button
            className="button small"
            type="button"
            onClick={() => copy(token, "Token")}
          >
            Copy token
          </button>
        </div>
      </div>
      <p className="help">
        The JSON configuration includes this token. Use it only in private
        client settings. Ask the agent to list projects and open project{" "}
        <code>{projectId}</code>.
      </p>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {fallback && (
        <textarea
          key={fallback}
          readOnly
          aria-label="Copy manually"
          ref={(element) => {
            element?.select();
          }}
          value={fallback}
          rows={5}
        />
      )}
      <div className="member-actions">
        <button className="button" type="button" onClick={copyConfig}>
          Copy MCP config
        </button>
        <button className="button primary" type="button" onClick={close}>
          Done
        </button>
      </div>
    </>
  );
}
