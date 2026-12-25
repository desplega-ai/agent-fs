import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage, JSONRPCRequest, RequestId } from "@modelcontextprotocol/sdk/types.js";
// Not from "@/core": loading all of it doubles the time an MCP host waits for this proxy.
import { addClientHeaders, API_HEADERS_ENV, resolveApiHeaders } from "@/core/api-headers.js";
import { getStoredConfig } from "@/core/config.js";
import { fetchWithTrace } from "@/core/otel.js";

// Bun also loads a .env from the directory the MCP host spawns us in, so env
// overrides may not come from the user. The stored key only goes to the server
// stored next to it; an env URL needs an env key, and PORT/HOST (server-side
// settings) never pick the target.
const config = getStoredConfig();
const envUrl = process.env.AGENT_FS_API_URL || undefined;
const envKey = process.env.AGENT_FS_API_KEY || undefined;

if (envUrl && !envKey) {
  console.error(
    "Error: AGENT_FS_API_URL is set without AGENT_FS_API_KEY. Set both, or save the URL with `agent-fs config set apiUrl <url>`."
  );
  process.exit(1);
}

const apiUrl = envUrl ?? config.apiUrl ?? `http://${config.server.host}:${config.server.port}`;
const apiKey = envKey ?? config.apiKey ?? config.auth?.apiKey;

if (!apiKey) {
  console.error("Error: No API key. Register with `agent-fs auth register` or set AGENT_FS_API_KEY.");
  process.exit(1);
}

// Saved headers can hold credentials, so like the stored key they only go to the stored server.
let extraHeaders: Headers | null;
try {
  extraHeaders = resolveApiHeaders(envUrl ? undefined : config.apiHeaders);
} catch (err: any) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
if (envUrl && config.apiHeaders && !process.env[API_HEADERS_ENV]?.trim()) {
  console.error(`Warning: the saved apiHeaders are not sent to AGENT_FS_API_URL. Set ${API_HEADERS_ENV} to send headers there.`);
}

/**
 * One request to the server's /mcp endpoint. The server keeps no session and
 * answers with plain JSON, so the host's own messages can go through as they
 * are: a second MCP handshake here would only cost round trips.
 */
async function forward(request: JSONRPCRequest, signal?: AbortSignal): Promise<JSONRPCMessage> {
  const res = await fetchWithTrace(`${apiUrl}/mcp`, addClientHeaders({
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(request),
    signal,
  }, extraHeaders));
  if (!res.ok) {
    const text = await res.text();
    // A gateway can repeat the extra headers in its answer.
    const detail = extraHeaders ? "" : `: ${text}`;
    throw Object.assign(new Error(`agent-fs answered HTTP ${res.status}${detail}`), { code: res.status });
  }
  // The parse error quotes the body, where a gateway can repeat the extra headers.
  const reply = await res.json().catch(() => null);
  // Another service, or a gateway in between: the host would wait forever for its own id.
  if (reply?.jsonrpc !== "2.0" || reply.id !== request.id) throw new Error(`${apiUrl} did not answer as an MCP server`);
  return reply;
}

const stdio = new StdioServerTransport();
const waiting = new Set<RequestId>();
stdio.onmessage = async (message) => {
  if (!("method" in message)) return;
  // A cancelled request must get no answer. Other notifications mean nothing to a server without sessions.
  if (message.method === "notifications/cancelled") waiting.delete(message.params?.requestId as RequestId);
  if (!("id" in message)) return;
  waiting.add(message.id);
  let reply: JSONRPCMessage;
  try {
    reply = await forward(message);
  } catch (err: any) {
    const code = Number.isSafeInteger(err?.code) ? err.code : -32603;
    reply = { jsonrpc: "2.0", id: message.id, error: { code, message: String(err?.message ?? err) } };
  }
  if (waiting.delete(message.id)) await stdio.send(reply);
};
await stdio.start();

// Tell the user at once when the server is down or refuses the key. The host is served meanwhile.
try {
  await forward({ jsonrpc: "2.0", id: 0, method: "ping" }, AbortSignal.timeout(60_000));
} catch {
  console.error(
    `Cannot connect to agent-fs at ${apiUrl}.\n` +
    `Start a daemon with \`agent-fs daemon start\` or set AGENT_FS_API_URL and AGENT_FS_API_KEY to connect to a remote server.`
  );
  process.exit(1);
}

console.error("[agent-fs] MCP proxy connected to " + apiUrl);
