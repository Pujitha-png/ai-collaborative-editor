import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor, JSONContent } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import Collaboration from "@tiptap/extension-collaboration";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { AiSuggestionMark } from "./aiSuggestionMark.js";

type AiIntent = "continue_paragraph" | "rewrite_selection" | "summarise" | "expand" | "todo" | "translate";

type CursorState = {
  name: string;
  color: string;
  cursor: number;
};

type GhostState = {
  active: boolean;
  text: string;
  pos: number;
  autoInsert: boolean;
};

type AiPresenceState = {
  active: boolean;
  pos: number;
};

type SlashMenuState = {
  open: boolean;
  pos: number;
  intent: AiIntent;
};

type ContextState = {
  intent: AiIntent;
  chars: number;
};

type CommandItem = {
  intent: AiIntent;
  command: string;
  testId: string;
  label: string;
};

const COMMANDS: CommandItem[] = [
  { intent: "expand", command: "expand", testId: "slash-cmd-expand", label: "Expand the current thought" },
  { intent: "summarise", command: "summarise", testId: "slash-cmd-summarise", label: "Summarise the content above" },
  { intent: "rewrite_selection", command: "rewrite", testId: "slash-cmd-rewrite", label: "Rewrite the selected text" },
  { intent: "todo", command: "todo", testId: "slash-cmd-todo", label: "Convert the text into a todo" },
  { intent: "translate", command: "translate", testId: "slash-cmd-translate", label: "Translate the current content" },
];

const USER_COLORS = ["#0f766e", "#b45309", "#2563eb", "#b91c1c", "#7c2d12", "#15803d"];

function readUserIdentity(): { name: string; color: string } {
  try {
    const sequenceKey = "ai-editor-user-seq";
    const nextSequence = Number(window.localStorage.getItem(sequenceKey) || "0") + 1;
    window.localStorage.setItem(sequenceKey, String(nextSequence));

    return {
      name: `User${nextSequence}`,
      color: USER_COLORS[(nextSequence - 1) % USER_COLORS.length],
    };
  } catch {
    return { name: "User1", color: USER_COLORS[0] };
  }
}

function parseSseToken(block: string): string | null {
  const dataLine = block
    .split("\n")
    .find((line) => line.startsWith("data: "));

  if (!dataLine) {
    return null;
  }

  try {
    const parsed = JSON.parse(dataLine.slice(6)) as { token?: string };
    return parsed.token ?? null;
  } catch {
    return null;
  }
}

export default function App() {
  const backendHttpUrl = import.meta.env.VITE_BACKEND_HTTP_URL || "http://localhost:3001";
  const backendWsUrl = import.meta.env.VITE_BACKEND_WS_URL || "ws://localhost:3001/yjs";
  const documentName = "shared-document";

  const yDoc = useMemo(() => new Y.Doc(), []);
  const editorShellRef = useRef<HTMLDivElement | null>(null);
  const providerRef = useRef<WebsocketProvider | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const ghostRef = useRef<GhostState>({ active: false, text: "", pos: 1, autoInsert: false });
  const slashMenuRef = useRef<SlashMenuState>({ open: false, pos: 1, intent: "continue_paragraph" });
  const abortRef = useRef<AbortController | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  const [identity] = useState(readUserIdentity);
  const [ghost, setGhost] = useState<GhostState>({ active: false, text: "", pos: 1, autoInsert: false });
  const [aiPresence, setAiPresence] = useState<AiPresenceState>({ active: false, pos: 1 });
  const [slashMenu, setSlashMenu] = useState<SlashMenuState>({ open: false, pos: 1, intent: "continue_paragraph" });
  const [contextState, setContextState] = useState<ContextState>({ intent: "continue_paragraph", chars: 0 });
  const [stats, setStats] = useState({ accepted: 0, rejected: 0 });
  const [remoteUsers, setRemoteUsers] = useState<CursorState[]>([]);

  useEffect(() => {
    ghostRef.current = ghost;
  }, [ghost]);

  useEffect(() => {
    slashMenuRef.current = slashMenu;
  }, [slashMenu]);

  const updateContextFromEditor = (currentEditor: Editor, intentOverride?: AiIntent) => {
    const { from, to } = currentEditor.state.selection;
    const precedingText = currentEditor.state.doc.textBetween(0, from, "\n", "\n");
    const followingText = currentEditor.state.doc.textBetween(to, currentEditor.state.doc.content.size, "\n", "\n");
    const selectedText = from === to ? "" : currentEditor.state.doc.textBetween(from, to, "\n", "\n");

    setContextState({
      intent: intentOverride ?? (selectedText ? "rewrite_selection" : "continue_paragraph"),
      chars: precedingText.length + followingText.length + selectedText.length,
    });
  };

  const publishCursorState = (currentEditor: Editor) => {
    const provider = providerRef.current;
    if (!provider) {
      return;
    }

    const { from, to } = currentEditor.state.selection;
    provider.awareness.setLocalStateField("cursor", { anchor: from, head: to });
    provider.awareness.setLocalStateField("user", identity);
  };

  const clearGhost = () => {
    const currentGhost = ghostRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    setGhost({ active: false, text: "", pos: currentGhost.pos, autoInsert: false });
    setAiPresence({ active: false, pos: currentGhost.pos });
  };

  const insertAiText = (text: string, replaceRange?: { from: number; to: number }) => {
    const currentEditor = editorRef.current;
    if (!currentEditor || !text) {
      return;
    }

    const content: JSONContent = {
      type: "text",
      text,
      marks: [{ type: "aiSuggestion" }],
    };

    if (replaceRange) {
      currentEditor.chain().focus().insertContentAt(replaceRange, content).run();
      return;
    }

    const position = Math.max(1, Math.min(ghostRef.current.pos, currentEditor.state.doc.content.size));
    currentEditor.chain().focus().insertContentAt(position, content).run();
  };

  const acceptGhostSuggestion = () => {
    const currentGhost = ghostRef.current;
    if (!currentGhost.active || !currentGhost.text) {
      return;
    }

    const currentEditor = editorRef.current;
    const selectionRange = currentEditor && !currentEditor.state.selection.empty
      ? { from: currentEditor.state.selection.from, to: currentEditor.state.selection.to }
      : undefined;

    abortRef.current?.abort();
    abortRef.current = null;
    insertAiText(currentGhost.text, selectionRange);
    setGhost({ active: false, text: "", pos: currentGhost.pos, autoInsert: false });
    setAiPresence({ active: false, pos: currentGhost.pos });
    setStats((current) => ({ ...current, accepted: current.accepted + 1 }));
  };

  const rejectGhostSuggestion = () => {
    const currentGhost = ghostRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    setGhost({ active: false, text: "", pos: currentGhost.pos, autoInsert: false });
    setAiPresence({ active: false, pos: currentGhost.pos });
    setStats((current) => ({ ...current, rejected: current.rejected + 1 }));
  };

  const getRelativePoint = (position: number): { left: number; top: number } | null => {
    const currentEditor = editorRef.current;
    const shell = editorShellRef.current;

    if (!currentEditor || !shell) {
      return null;
    }

    const safePosition = Math.max(1, Math.min(position, currentEditor.state.doc.content.size));

    try {
      const coords = currentEditor.view.coordsAtPos(safePosition);
      const bounds = shell.getBoundingClientRect();
      return {
        left: coords.left - bounds.left,
        top: coords.bottom - bounds.top,
      };
    } catch {
      return null;
    }
  };

  const startAiRequest = async (intent: AiIntent, autoInsert: boolean) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) {
      return;
    }

    const { from, to } = currentEditor.state.selection;
    const documentContent = currentEditor.getText();
    const precedingText = currentEditor.state.doc.textBetween(0, from, "\n", "\n");
    const followingText = currentEditor.state.doc.textBetween(to, currentEditor.state.doc.content.size, "\n", "\n");
    const selectedText = from === to ? null : currentEditor.state.doc.textBetween(from, to, "\n", "\n");

    setContextState({
      intent,
      chars: precedingText.length + followingText.length + (selectedText?.length ?? 0),
    });
    setAiPresence({ active: true, pos: from });
    setGhost({ active: true, text: "", pos: from, autoInsert });

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await fetch(`${backendHttpUrl}/api/ai/complete`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          documentContent,
          cursorPosition: from,
          precedingText,
          followingText,
          intent,
          selectedText,
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`AI request failed with status ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let accumulated = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }

        buffered += decoder.decode(value, { stream: true });
        let boundary = buffered.indexOf("\n\n");

        while (boundary !== -1) {
          const block = buffered.slice(0, boundary);
          buffered = buffered.slice(boundary + 2);
          const token = parseSseToken(block);

          if (token) {
            accumulated += token;
            setGhost({ active: true, text: accumulated, pos: from, autoInsert });
          }

          boundary = buffered.indexOf("\n\n");
        }
      }

      if (autoInsert && accumulated) {
        const replacementRange = from === to ? undefined : { from, to };
        insertAiText(accumulated, replacementRange);
        setStats((current) => ({ ...current, accepted: current.accepted + 1 }));
        setGhost({ active: false, text: "", pos: from, autoInsert: false });
      } else {
        setGhost({ active: accumulated.length > 0, text: accumulated, pos: from, autoInsert });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(error);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setAiPresence({ active: false, pos: from });
    }
  };

  const triggerInlineCompletion = () => {
    void startAiRequest("continue_paragraph", false);
  };

  const triggerSlashCommand = (intent: AiIntent) => {
    setSlashMenu({ open: false, pos: slashMenuRef.current.pos, intent });
    void startAiRequest(intent, true);
  };

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ history: false }),
      Placeholder.configure({ placeholder: "Write collaboratively. Try / for commands or Ask AI for a continuation." }),
      Collaboration.configure({ document: yDoc }),
      AiSuggestionMark,
    ],
    content: "",
    editorProps: {
      attributes: {
        class: "editor-surface",
        spellcheck: "true",
      },
      handleKeyDown: (_view, event) => {
        const currentEditor = editorRef.current;
        const currentGhost = ghostRef.current;
        const currentSlashMenu = slashMenuRef.current;

        if (currentGhost.active && event.key === "Tab") {
          event.preventDefault();
          acceptGhostSuggestion();
          return true;
        }

        if (currentGhost.active && event.key === "Escape") {
          event.preventDefault();
          rejectGhostSuggestion();
          return true;
        }

        if (currentSlashMenu.open && event.key === "Escape") {
          event.preventDefault();
          setSlashMenu({ ...currentSlashMenu, open: false });
          return true;
        }

        if (event.key === "/" && currentEditor && !event.metaKey && !event.ctrlKey && !event.altKey) {
          const { from, to } = currentEditor.state.selection;
          if (from !== to) {
            return false;
          }

          const before = currentEditor.state.doc.textBetween(Math.max(0, from - 1), from, "\n", "\n");
          if (from <= 1 || before === "" || /\s/.test(before)) {
            event.preventDefault();
            setSlashMenu({ open: true, pos: from, intent: "continue_paragraph" });
            updateContextFromEditor(currentEditor, "continue_paragraph");
            return true;
          }
        }

        if (currentGhost.active && event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          rejectGhostSuggestion();
        }

        return false;
      },
    },
    onCreate: ({ editor: currentEditor }) => {
      updateContextFromEditor(currentEditor, "continue_paragraph");
      publishCursorState(currentEditor);
    },
    onSelectionUpdate: ({ editor: currentEditor }) => {
      const inferredIntent = currentEditor.state.selection.empty ? "continue_paragraph" : "rewrite_selection";
      updateContextFromEditor(currentEditor, inferredIntent);
      publishCursorState(currentEditor);
    },
    onUpdate: ({ editor: currentEditor }) => {
      publishCursorState(currentEditor);
    },
  });

  useEffect(() => {
    editorRef.current = editor;
    if (!editor) {
      return;
    }

    const provider = new WebsocketProvider(backendWsUrl, documentName, yDoc, {
      connect: true,
    });

    providerRef.current = provider;
    provider.awareness.setLocalStateField("user", identity);

    const refreshRemoteUsers = () => {
      const nextUsers: CursorState[] = [];

      provider.awareness.getStates().forEach((state, clientId) => {
        if (clientId === provider.awareness.clientID) {
          return;
        }

        const user = state.user as { name?: string; color?: string } | undefined;
        const cursor = state.cursor as { anchor?: number } | undefined;

        if (!user?.name || typeof cursor?.anchor !== "number") {
          return;
        }

        nextUsers.push({
          name: user.name,
          color: user.color || USER_COLORS[clientId % USER_COLORS.length],
          cursor: cursor.anchor,
        });
      });

      setRemoteUsers(nextUsers);
    };

    provider.awareness.on("change", refreshRemoteUsers);
    refreshRemoteUsers();

    const bumpLayout = () => setLayoutTick((current) => current + 1);
    window.addEventListener("resize", bumpLayout);
    window.addEventListener("scroll", bumpLayout, true);

    const observer = new ResizeObserver(bumpLayout);
    if (editorShellRef.current) {
      observer.observe(editorShellRef.current);
    }

    return () => {
      provider.awareness.off("change", refreshRemoteUsers);
      provider.destroy();
      providerRef.current = null;
      editorRef.current = null;
      window.removeEventListener("resize", bumpLayout);
      window.removeEventListener("scroll", bumpLayout, true);
      observer.disconnect();
    };
  }, [backendWsUrl, documentName, identity, editor, yDoc]);

  const ghostPoint = ghost.active ? getRelativePoint(ghost.pos) : null;
  const aiPoint = aiPresence.active ? getRelativePoint(aiPresence.pos) : null;
  const slashPoint = slashMenu.open ? getRelativePoint(slashMenu.pos) : null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">AI-native collaborative editor</p>
          <h1>Transparent human + machine editing</h1>
        </div>

        <div className="topbar-actions">
          <button className="primary-button" type="button" onClick={triggerInlineCompletion} disabled={!editor}>
            Ask AI
          </button>
          <div className="identity-chip" style={{ ["--identity-color" as string]: identity.color }}>
            {identity.name}
          </div>
        </div>
      </header>

      <main className="layout">
        <section className="editor-panel" ref={editorShellRef}>
          <div className="editor-toolbar">
            <span className="status-pill">Room: {documentName}</span>
            <span className="status-pill">Backend: {backendHttpUrl}</span>
            <span className="status-pill">Layout tick {layoutTick}</span>
          </div>

          <div className="editor-stage">
            <EditorContent editor={editor} />

            {remoteUsers.map((user) => {
              const point = getRelativePoint(user.cursor);
              if (!point) {
                return null;
              }

              return (
                <div
                  key={user.name}
                  className="remote-cursor"
                  data-testid={`user-cursor-${user.name}`}
                  style={{ left: `${point.left}px`, top: `${point.top}px`, ["--cursor-color" as string]: user.color }}
                >
                  <span className="remote-cursor-bar" />
                  <span className="remote-cursor-label">{user.name}</span>
                </div>
              );
            })}

            {aiPoint ? (
              <div
                className="ai-presence"
                data-testid="ai-presence-indicator"
                style={{ left: `${aiPoint.left}px`, top: `${aiPoint.top}px` }}
              >
                <span className="ai-presence-dot" />
                <span>AI collaborator</span>
              </div>
            ) : null}

            {ghostPoint && ghost.text ? (
              <div
                className="ghost-text"
                data-testid="ghost-text"
                style={{ left: `${ghostPoint.left}px`, top: `${ghostPoint.top}px` }}
              >
                {ghost.text}
              </div>
            ) : null}

            {slashPoint && slashMenu.open ? (
              <div
                className="slash-menu"
                data-testid="slash-command-menu"
                style={{ left: `${slashPoint.left}px`, top: `${slashPoint.top}px` }}
              >
                {COMMANDS.map((command) => (
                  <button
                    key={command.intent}
                    type="button"
                    className="slash-item"
                    data-testid={command.testId}
                    onClick={() => triggerSlashCommand(command.intent)}
                  >
                    /{command.command}
                    <span>{command.label}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        <aside className="side-panel">
          <article className="panel-card">
            <h2>AI Stats Panel</h2>
            <div className="stat-row">
              <span>Accepted</span>
              <strong data-testid="ai-stats-accepted">{stats.accepted}</strong>
            </div>
            <div className="stat-row">
              <span>Rejected</span>
              <strong data-testid="ai-stats-rejected">{stats.rejected}</strong>
            </div>
          </article>

          <article className="panel-card">
            <h2>AI Context Panel</h2>
            <div className="stat-row">
              <span>Intent</span>
              <strong data-testid="ai-context-intent">{contextState.intent}</strong>
            </div>
            <div className="stat-row">
              <span>Context chars</span>
              <strong data-testid="ai-context-chars">{contextState.chars}</strong>
            </div>
          </article>

          <article className="panel-card">
            <h2>Presence</h2>
            <p>
              Remote cursors, ghost text, and AI presence are rendered with awareness metadata and local overlay state.
            </p>
          </article>
        </aside>
      </main>
    </div>
  );
}