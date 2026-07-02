# AI Collaborative Editor

This workspace contains a containerized real-time collaborative rich-text editor built with React, Tiptap, Yjs, Express, and WebSockets. The design goal is to treat AI as a transparent participant: its output streams as ghost text first, then becomes a tracked suggestion when accepted.

## Architecture

The frontend runs a Tiptap editor backed by a shared Yjs document and a Yjs WebSocket provider. Awareness metadata is used for remote cursors, user identity, and a visible AI presence indicator. The backend hosts both the WebSocket bridge for Yjs sync and a streaming `POST /api/ai/complete` endpoint that forwards contextual requests to an LLM provider, or falls back to a deterministic mock when no key is configured.

## Key Choices

- Yjs was used because it converges without a central operation sequencer and handles concurrent edits cleanly.
- Tiptap was used because it exposes ProseMirror decorations, collaborative document binding, and custom marks for tracked AI suggestions.
- Ghost text is kept out of the shared CRDT state until the user accepts it, which prevents transient AI tokens from polluting the shared document.
- Slash commands are routed through the same AI endpoint, but the result is committed as a marked suggestion so the origin remains visible in the document history.

## Run With Docker

```bash
docker compose up --build
```

The backend is available on port `3001` and the frontend on `5173`.

## Environment

Copy `.env.example` to your local environment and provide real values when needed.

- `PORT` controls the backend HTTP/WebSocket port.
- `LLM_API_KEY` is required only when using a live LLM provider.
- `LLM_PROVIDER` defaults to `openai`.
- `LLM_MODEL` defaults to `gpt-4o-mini`.

## Behavior

- Open multiple browser windows to see Yjs collaboration and awareness updates.
- Use `Ask AI` for inline ghost-text completions that can be accepted with `Tab` or rejected with `Escape`.
- Type `/` on a blank line or after whitespace to open the slash command palette.
- Accepted AI text is rendered with the `ai-suggestion` mark and `data-testid="ai-suggestion-accepted"`.

## Notes

The current backend keeps Yjs state in memory only. That is sufficient for local development and evaluation, but a production deployment should add persistence such as LevelDB or a database adapter.