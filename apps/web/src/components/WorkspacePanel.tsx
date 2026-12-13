"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import type { WorkspaceRecord } from "@/lib/types";

interface WorkspacePanelProps {
  open: boolean;
  signedIn: boolean;
  currentLayout: Record<string, unknown>;
  onClose: () => void;
  onLoad: (layout: Record<string, unknown>) => void;
  onRequestSignIn: () => void;
}

export default function WorkspacePanel({
  open,
  signedIn,
  currentLayout,
  onClose,
  onLoad,
  onRequestSignIn,
}: WorkspacePanelProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !signedIn) return;
    let active = true;
    api
      .workspaces()
      .then((response) => {
        if (active) setWorkspaces(response.data.workspaces);
      })
      .catch((caught) => {
        if (active) setError(caught instanceof ApiError ? caught.message : "Could not load workspaces.");
      });
    return () => {
      active = false;
    };
  }, [open, signedIn]);

  if (!open) return null;

  const save = async () => {
    if (busy || !signedIn) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.createWorkspace(
        name.trim() || `Layout ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
        currentLayout,
      );
      setWorkspaces((previous) => [response.data, ...previous]);
      setName("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not save the workspace.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (workspace: WorkspaceRecord) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.deleteWorkspace(workspace.id);
      setWorkspaces(response.data.workspaces);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not delete the workspace.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="workspace-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Saved workspaces"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-head">
          <span className="command-kicker">WORKSPACES · SAVED LAYOUTS</span>
          <button className="command-close" onClick={onClose} aria-label="Close workspaces">
            ESC
          </button>
        </div>

        {!signedIn ? (
          <div className="workspace-signed-out">
            <p>Sign in to save and reload workspace layouts on the server.</p>
            <button className="auth-submit" onClick={onRequestSignIn}>
              SIGN IN
            </button>
          </div>
        ) : (
          <>
            <div className="workspace-save">
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Workspace name (optional)"
                maxLength={60}
              />
              <button onClick={save} disabled={busy}>
                SAVE CURRENT
              </button>
            </div>

            {error ? (
              <div className="command-error" role="alert">
                {error}
              </div>
            ) : null}

            <div className="workspace-list">
              {workspaces.length === 0 ? (
                <div className="command-empty">
                  <p className="command-hint">No saved workspaces yet.</p>
                </div>
              ) : (
                workspaces.map((workspace) => (
                  <div className="workspace-row" key={workspace.id}>
                    <div className="workspace-row-main">
                      <span className="workspace-row-name">{workspace.name}</span>
                      <span className="workspace-row-time">
                        {formatUtc(workspace.updated_at)} ·{" "}
                        {Object.keys(workspace.layout).length} keys
                      </span>
                    </div>
                    <button
                      className="workspace-action"
                      onClick={() => {
                        onLoad(workspace.layout);
                        onClose();
                      }}
                    >
                      LOAD
                    </button>
                    <button
                      className="workspace-action is-danger"
                      onClick={() => remove(workspace)}
                      disabled={busy}
                      aria-label={`Delete ${workspace.name}`}
                    >
                      DELETE
                    </button>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
