/**
 * @forgeframe/server — MCP Streamable HTTP endpoint (:3001/mcp)
 *
 * Mounts the Model Context Protocol Streamable HTTP transport on the daemon's
 * existing Hono server, so every body (phone PWA, Poke, Hermes, remote Claude
 * Code) dials ONE resident brain instead of spawning its own stdio copy.
 *
 * Security model — FAIL CLOSED at every gate:
 *
 *   1. Origin validation (DNS-rebinding protection): absent Origin (curl /
 *      native clients) and loopback origins are allowed; anything else → 403.
 *   2. Bearer auth: no/invalid Authorization → 401. Unauthenticated MCP is
 *      never served, even if no token is configured (nothing to match → 401).
 *   3. Tier mapping: the sovereign token (~/.forgeframe/token) opens a
 *      SOVEREIGN session (full content); the optional frontier token
 *      (~/.forgeframe/token.frontier) opens a FRONTIER session (seam-filtered:
 *      local-only invisible, sensitive redacted).
 *   4. Tier binding: an mcp-session-id can only be used with a token of the
 *      tier that created it — a frontier token cannot ride a sovereign
 *      session, nor vice versa → 403.
 *
 * Session management is the SDK's own Streamable HTTP semantics
 * (WebStandardStreamableHTTPServerTransport in stateful mode): the initialize
 * POST mints an mcp-session-id, subsequent GET/POST/DELETE carry it, DELETE
 * terminates it. Nothing is hand-rolled.
 */

import { randomUUID } from 'crypto';
import type { Hono, Context } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { safeEqual } from './auth.js';
import type { McpTokens } from './token.js';
import type { SeamTier } from './seam.js';

export interface McpSessionHandle {
  server: McpServer;
  /** Called once when the MCP session's transport closes. */
  onClose?: () => void;
}

export interface McpHttpOptions {
  /** Build a fresh McpServer pinned to the caller's seam tier (one per MCP session). */
  buildServer: (tier: SeamTier) => McpSessionHandle;
  /**
   * Token source, read per-request so tokens can be rotated or the frontier
   * token provisioned without restarting the daemon.
   */
  loadTokens: () => McpTokens;
}

interface SessionEntry {
  transport: WebStandardStreamableHTTPServerTransport;
  tier: SeamTier;
}

/** Loopback hostnames accepted in an Origin header. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * DNS-rebinding protection. Absent Origin is allowed (curl, native MCP
 * clients); loopback origins are allowed; everything else — including
 * unparseable values and the literal 'null' origin — is rejected.
 */
export function originAllowed(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Map an Authorization header to a seam tier. Returns null when the header is
 * missing, malformed, or matches no configured token — the caller must 401.
 * Comparisons are timing-safe. Sovereign is checked first; if both tokens are
 * (mis)configured to the same value, the caller gets sovereign, which is the
 * tier that token legitimately grants anyway.
 */
export function resolveTier(header: string | undefined, tokens: McpTokens): SeamTier | null {
  const bearer = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) return null;
  if (tokens.sovereign && safeEqual(bearer, tokens.sovereign)) return 'sovereign';
  if (tokens.frontier && safeEqual(bearer, tokens.frontier)) return 'frontier';
  return null;
}

function jsonRpcError(c: Context, status: 400 | 403 | 404, code: number, message: string) {
  return c.json({ jsonrpc: '2.0', error: { code, message }, id: null }, status);
}

/**
 * Register the /mcp route on an existing Hono app.
 * Returns the live session map (exposed for tests and future introspection).
 */
export function registerMcpRoutes(app: Hono, opts: McpHttpOptions): Map<string, SessionEntry> {
  const sessions = new Map<string, SessionEntry>();

  app.all('/mcp', async (c) => {
    // Gate 1: Origin (DNS-rebinding protection).
    if (!originAllowed(c.req.header('origin'))) {
      return jsonRpcError(c, 403, -32000, 'Forbidden: origin not allowed');
    }

    // Gate 2: Bearer auth → tier. Fail closed: no match, no service.
    const tier = resolveTier(c.req.header('authorization'), opts.loadTokens());
    if (!tier) {
      c.header('WWW-Authenticate', 'Bearer realm="forgeframe-mcp"');
      return c.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }, 401);
    }

    // Existing session: route to its transport (SDK handles the rest).
    const sessionId = c.req.header('mcp-session-id');
    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) {
        return jsonRpcError(c, 404, -32001, 'Session not found');
      }
      // Gate 4: tier binding — a token cannot ride a session of another tier.
      if (entry.tier !== tier) {
        return jsonRpcError(c, 403, -32000, 'Forbidden: session tier mismatch');
      }
      return entry.transport.handleRequest(c.req.raw);
    }

    // No session id: only an initialize POST may open a session.
    if (c.req.method !== 'POST') {
      return jsonRpcError(c, 400, -32000, 'Bad Request: mcp-session-id header required');
    }

    const body = await c.req.json().catch(() => undefined);
    const isInit = Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body);
    if (!isInit) {
      return jsonRpcError(c, 400, -32000, 'Bad Request: server not initialized (send initialize first)');
    }

    // New session: fresh McpServer pinned to this caller's tier, fresh transport.
    const handle = opts.buildServer(tier);
    let closed = false;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      if (transport.sessionId) sessions.delete(transport.sessionId);
      try {
        handle.onClose?.();
      } catch { /* session teardown is best-effort */ }
    };
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport, tier });
      },
      onsessionclosed: (sid) => {
        sessions.delete(sid);
      },
    });

    await handle.server.connect(transport);
    // connect() installs the protocol's own onclose — wrap it (do not replace)
    // so per-session cleanup still runs when the transport closes (DELETE or
    // server-side close).
    const protocolOnClose = transport.onclose;
    transport.onclose = () => {
      protocolOnClose?.();
      closeOnce();
    };
    // Body was consumed above for the initialize check — hand the parsed copy over.
    return transport.handleRequest(c.req.raw, { parsedBody: body });
  });

  return sessions;
}
