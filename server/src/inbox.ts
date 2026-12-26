// One Durable Object per signed-in user: holds that user's open inbox sockets (one per open app/tab)
// and fans incoming-call messages out to them. Hibernation API: idle sockets cost nothing, and
// the "ping"/"pong" auto-response keeps them alive without waking the object.

import { DurableObject } from "cloudflare:workers";

export class Inbox extends DurableObject {
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const proto = req.headers.get("sec-websocket-protocol");
    return new Response(null, { status: 101, webSocket: pair[0], headers: proto ? { "sec-websocket-protocol": proto.split(",")[0].trim() } : {} });
  }

  /** Sends msg to every open socket; returns how many received it. */
  async deliver(msg: unknown): Promise<number> {
    const text = JSON.stringify(msg);
    let n = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); n++; } catch { /* closed */ }
    }
    return n;
  }

  webSocketMessage() { /* inbound messages are not used; calls go through HTTP */ }
  webSocketClose(ws: WebSocket) { try { ws.close(); } catch { /* already closed */ } }
  webSocketError(ws: WebSocket) { try { ws.close(); } catch { /* already closed */ } }
}
