"use client";

import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "@/lib/api";
import type { AssistantAction, AssistantMessage, AssistantToolTrace } from "@/lib/types";

interface AssistantPanelProps {
  open: boolean;
  signedIn: boolean;
  context: { view: string; symbol: string };
  onClose: () => void;
  onRequestSignIn: () => void;
  onAction: (action: AssistantAction) => void;
}

interface ChatEntry extends AssistantMessage {
  id: number;
  model?: string;
  error?: boolean;
  trace?: AssistantToolTrace[];
  actions?: AssistantAction[];
}

const SUGGESTIONS = [
  "What's BTC-USD trading at right now?",
  "Open the News page and summarise the top headlines.",
  "Explain funding on perpetual futures.",
  "How is my account set up?",
];

const WELCOME: ChatEntry = {
  id: 0,
  role: "assistant",
  content:
    "I'm the Klurien assistant. I can read this terminal's market data, news and your read-only account summary, explain concepts and open workspace modules for you. I can't place or sign orders — that always happens in your own wallet. Model answers can be wrong; verify anything that matters.",
};

export default function AssistantPanel({
  open,
  signedIn,
  context,
  onClose,
  onRequestSignIn,
  onAction,
}: AssistantPanelProps) {
  const [entries, setEntries] = useState<ChatEntry[]>([WELCOME]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const sequenceRef = useRef(1);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    inputRef.current?.focus();
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight });
  }, [entries, busy]);

  const send = async (text: string) => {
    const content = text.trim();
    if (!content || busy) return;
    if (!signedIn) {
      setNotice("Sign in to use the assistant. Registration is open and instant.");
      return;
    }
    const userEntry: ChatEntry = {
      id: sequenceRef.current++,
      role: "user",
      content,
    };
    const history = [...entries.filter((entry) => !entry.error), userEntry];
    setEntries(history);
    setInput("");
    setNotice(null);
    setBusy(true);
    try {
      const response = await api.assistantChat(
        history.map(({ role, content: message }) => ({ role, content: message })),
        context,
      );
      setModel(response.data.model);
      setEntries((previous) => [
        ...previous,
        {
          id: sequenceRef.current++,
          role: "assistant",
          content: response.data.message.content,
          model: response.data.model,
          trace: response.data.trace ?? [],
          actions: response.data.actions ?? [],
        },
      ]);
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.code === "assistant_not_configured"
            ? "The assistant isn't configured on this deployment. Set ASSISTANT_API_KEY, or point ASSISTANT_BASE_URL at a self-hosted OpenAI-compatible model server."
            : error.message
          : "The assistant request failed.";
      setEntries((previous) => [
        ...previous,
        { id: sequenceRef.current++, role: "assistant", content: message, error: true },
      ]);
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <aside className="assistant-panel" aria-label="Klurien assistant">
      <header className="assistant-head">
        <div>
          <span className="assistant-title">
            <span className="assistant-mark" aria-hidden="true">
              K
            </span>
            Klurien Assistant
          </span>
          <small>
            {model ? `AI assistant · ${model}` : "AI assistant · server-side model"} · advisory
            only
          </small>
        </div>
        <button className="assistant-close" onClick={onClose} aria-label="Close assistant">
          ×
        </button>
      </header>

      <div className="assistant-body" ref={bodyRef}>
        {entries.map((entry) => (
          <div
            key={entry.id}
            className={`assistant-message is-${entry.role} ${entry.error ? "is-error" : ""}`}
          >
            <span className="assistant-role">
              {entry.role === "user" ? "You" : entry.error ? "Assistant · error" : "Assistant"}
            </span>
            <p>{entry.content}</p>
            {entry.trace && entry.trace.length > 0 ? (
              <ul className="assistant-trace" aria-label="Research steps">
                {entry.trace.map((step, index) => (
                  <li key={`${entry.id}-${index}`} className={step.ok ? "" : "is-error"}>
                    <span>{step.tool.replaceAll("_", " ")}</span> {step.summary}
                  </li>
                ))}
              </ul>
            ) : null}
            {entry.actions && entry.actions.length > 0 ? (
              <div className="assistant-actions">
                {entry.actions.map((action, index) => (
                  <button key={`${entry.id}-action-${index}`} onClick={() => onAction(action)}>
                    {action.type === "open_view" ? `Open ${action.view}` : `Show ${action.symbol}`}
                    <span aria-hidden="true"> →</span>
                  </button>
                ))}
              </div>
            ) : null}
            {entry.model ? <span className="assistant-model">{entry.model}</span> : null}
          </div>
        ))}
        {busy ? (
          <div className="assistant-message is-assistant is-busy">
            <span className="assistant-role">Assistant</span>
            <p>Thinking…</p>
          </div>
        ) : null}
        {entries.length <= 1 ? (
          <div className="assistant-suggestions">
            {SUGGESTIONS.map((suggestion) => (
              <button key={suggestion} onClick={() => void send(suggestion)}>
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {!signedIn ? (
        <div className="assistant-gate">
          <p>Sign in to ask the assistant. Registration is open and takes one form.</p>
          <button className="workspace-action" onClick={onRequestSignIn}>
            Sign in
          </button>
        </div>
      ) : null}

      {notice ? <p className="assistant-notice">{notice}</p> : null}

      <form
        className="assistant-form"
        onSubmit={(event) => {
          event.preventDefault();
          void send(input);
        }}
      >
        <textarea
          ref={inputRef}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send(input);
            }
          }}
          rows={2}
          maxLength={4000}
          placeholder="Ask about markets, risk, or this workspace…"
          aria-label="Message the assistant"
        />
        <div className="assistant-form-foot">
          <span>
            Enter sends · Shift+Enter newline · context: {context.view}
            {context.symbol ? ` · ${context.symbol}` : ""}
          </span>
          <button type="submit" disabled={busy || input.trim() === ""}>
            {busy ? "…" : "Send"}
          </button>
        </div>
      </form>
    </aside>
  );
}
