import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import { setupWSConnection } from "y-websocket/bin/utils.js";
import { aiRequestSchema, deriveIntent, streamAiCompletion } from "./ai.js";

dotenv.config();

const port = Number(process.env.PORT || 3001);
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.post("/api/ai/complete", async (req, res) => {
  const parsed = aiRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", issues: parsed.error.issues });
    return;
  }

  const payload = parsed.data;
  const intent = deriveIntent(payload);
  payload.intent = intent;

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let closed = false;
  req.on("close", () => {
    closed = true;
  });

  try {
    await streamAiCompletion(payload, (chunk) => {
      if (closed) {
        return;
      }
      res.write(`data: ${JSON.stringify({ token: chunk })}\n\n`);
    });
    if (!closed) {
      res.write(`event: done\ndata: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    }
  } catch (error) {
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: error instanceof Error ? error.message : "AI stream failed" })}\n\n`);
      res.end();
    }
  }
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/yjs")) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      setupWSConnection(ws, request);
    });
    return;
  }
  socket.destroy();
});

server.listen(port, () => {
  console.log(`Backend listening on ${port}`);
});
