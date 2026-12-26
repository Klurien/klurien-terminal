"use client";

import Dialog from "./Dialog";

interface ShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

const GROUPS: Array<{
  title: string;
  rows: Array<{ keys: string[]; label: string }>;
}> = [
  {
    title: "Search",
    rows: [
      { keys: ["⌘", "K"], label: "Open instrument search and commands (Ctrl+K elsewhere)" },
      { keys: ["/"], label: "Open search and commands" },
      { keys: ["?"], label: "Show this shortcut reference" },
      { keys: ["Esc"], label: "Close the active overlay or leave chart focus" },
    ],
  },
  {
    title: "Go to workspace",
    rows: [
      { keys: ["G", "O"], label: "Overview" },
      { keys: ["G", "M"], label: "Markets" },
      { keys: ["G", "T"], label: "Trading" },
      { keys: ["G", "C"], label: "Crypto Desk" },
      { keys: ["G", "W"], label: "Wallet" },
      { keys: ["G", "Q"], label: "Quant Lab" },
      { keys: ["G", "V"], label: "Visuals" },
      { keys: ["G", "R"], label: "Research" },
      { keys: ["G", "N"], label: "News" },
      { keys: ["G", "L"], label: "Learn" },
    ],
  },
  {
    title: "Charts",
    rows: [
      { keys: ["Alt", "1"], label: "Focus the primary chart panel" },
      { keys: ["Alt", "2"], label: "Open or focus the comparison panel" },
      { keys: ["Alt", "L"], label: "Link both panels to the same instrument" },
    ],
  },
];

/**
 * Keyboard reference. Lists only bindings the terminal actually implements;
 * `G` sequences wait up to 1.5 s for the second key and are ignored while
 * typing in a field or when a dialog is open.
 */
export default function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  if (!open) return null;
  return (
    <Dialog open={open} label="Keyboard shortcuts" className="shortcuts-panel" onClose={onClose}>
      <div className="command-head">
        <span className="command-kicker">KEYBOARD REFERENCE</span>
        <button type="button" className="command-close" onClick={onClose} aria-label="Close keyboard shortcuts">
          Close ✕
        </button>
      </div>
      <div className="shortcuts-body">
        {GROUPS.map((group) => (
          <section className="shortcut-group" key={group.title} aria-label={group.title}>
            <h3>{group.title}</h3>
            <dl className="shortcut-list">
              {group.rows.map((row) => (
                <div className="shortcut-row" key={`${group.title}-${row.label}`}>
                  <dt>
                    {row.keys.map((key, index) => (
                      <span key={`${key}-${index}`}>
                        {index > 0 ? <span className="shortcut-then">then</span> : null}
                        <kbd>{key}</kbd>
                      </span>
                    ))}
                  </dt>
                  <dd>{row.label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <p className="shortcut-foot">
          Sequences work when focus is not inside a text field, select or open dialog. Every
          action here is also available from the workspace tabs and the ⌘K command list.
        </p>
      </div>
    </Dialog>
  );
}
