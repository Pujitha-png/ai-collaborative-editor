import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { createServer } from "http";
import type { IncomingMessage } from "http";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket, { WebSocketServer } from "ws";
import * as awarenessProtocol from "y-protocols/awareness.js";
import * as syncProtocol from "y-protocols/sync.js";
import * as Y from "yjs";
import { aiRequestSchema, deriveIntent, streamAiCompletion } from "./ai.js";

dotenv.config();

const port = Number(process.env.PORT || 3001);
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

type RoomState = {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  connections: Set<WebSocket>;
  closeHandlers: WeakMap<WebSocket, () => void>;
  awarenessClients: WeakMap<WebSocket, Set<number>>;
};

const rooms = new Map<string, RoomState>();

function getRoom(roomName: string): RoomState {
  const existingRoom = rooms.get(roomName);
  if (existingRoom) {
    return existingRoom;
  }

  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState(null);
  const connections = new Set<WebSocket>();
  const closeHandlers = new WeakMap<WebSocket, () => void>();
  const awarenessClients = new WeakMap<WebSocket, Set<number>>();

  doc.on("update", (update, origin) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeUpdate(encoder, update);
    const payload = encoding.toUint8Array(encoder);

    connections.forEach((connection) => {
      if (connection.readyState !== WebSocket.OPEN || connection === origin) {
        return;
      }

      connection.send(payload);
    });
  });

  awareness.on("update", (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    const { added, updated, removed } = change;
    const changedClients = [...added, ...updated, ...removed];
    if (changedClients.length === 0) {
      return;
    }

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients));
    const payload = encoding.toUint8Array(encoder);

    connections.forEach((connection) => {
      if (connection.readyState !== WebSocket.OPEN || connection === origin) {
        return;
      }

      connection.send(payload);
    });
  });

  const roomState: RoomState = { doc, awareness, connections, closeHandlers, awarenessClients };
  rooms.set(roomName, roomState);
  return roomState;
}

function clearRoomIfEmpty(roomName: string) {
  const room = rooms.get(roomName);
  if (!room || room.connections.size > 0) {
    return;
  }

  room.awareness.destroy();
  room.doc.destroy();
  rooms.delete(roomName);
}

function roomNameFromRequest(request: IncomingMessage): string {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  const roomPath = url.pathname.replace(/^\/yjs\/?/, "").replace(/^\//, "");
  return roomPath || "default";
}

function broadcastAwareness(room: RoomState, connection: WebSocket) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(
    encoder,
    awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(room.awareness.getStates().keys())),
  );
  connection.send(encoding.toUint8Array(encoder));
}

function extractAwarenessClientIds(update: Uint8Array): number[] {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  const clientIds: number[] = [];

  for (let index = 0; index < count; index += 1) {
    const clientID = decoding.readVarUint(decoder);
    decoding.readVarUint(decoder);
    decoding.readVarString(decoder);
    clientIds.push(clientID);
  }

  return clientIds;
}

function handleRoomConnection(roomName: string, connection: WebSocket) {
  const room = getRoom(roomName);
  room.connections.add(connection);

  const handleMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    const input = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(Buffer.isBuffer(data) ? data : Buffer.concat(data));

    if (!isBinary && input.byteLength === 0) {
      return;
    }

    const decoder = decoding.createDecoder(input);
    const messageType = decoding.readVarUint(decoder);

    if (messageType === 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.readSyncMessage(decoder, encoder, room.doc, connection);

      if (encoding.length(encoder) > 1) {
        connection.send(encoding.toUint8Array(encoder));
      }
      return;
    }

    if (messageType === 1) {
      const update = decoding.readVarUint8Array(decoder);
      const knownClientIds = room.awarenessClients.get(connection) ?? new Set<number>();
      extractAwarenessClientIds(update).forEach((clientID) => knownClientIds.add(clientID));
      room.awarenessClients.set(connection, knownClientIds);
      awarenessProtocol.applyAwarenessUpdate(room.awareness, update, connection);
      return;
    }

    if (messageType === 3) {
      broadcastAwareness(room, connection);
    }
  };

  const handleClose = () => {
    room.connections.delete(connection);
    const knownClientIds = room.awarenessClients.get(connection);
    if (knownClientIds && knownClientIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(room.awareness, Array.from(knownClientIds), connection);
    }
    room.awarenessClients.delete(connection);
    clearRoomIfEmpty(roomName);
  };

  room.closeHandlers.set(connection, handleClose);

  connection.on("message", handleMessage);
  connection.on("close", () => {
    connection.removeListener("message", handleMessage);
    const handler = room.closeHandlers.get(connection);
    handler?.();
    room.closeHandlers.delete(connection);
  });

  broadcastAwareness(room, connection);
}

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "1mb" }));

app.get(["/health", "/healthz"], (_req, res) => {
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
      handleRoomConnection(roomNameFromRequest(request), ws);
    });
    return;
  }
  socket.destroy();
});

server.listen(port, () => {
  console.log(`Backend listening on ${port}`);
});
