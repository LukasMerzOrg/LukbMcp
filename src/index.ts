import { mcpAuthMetadataRouter, requireBearerAuth, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import express from "express";
import { createVerifier, discover } from "./auth.js";
import { config } from "./config.js";
import { openDb, openReadonly } from "./db.js";
import { createMcpServer } from "./mcp.js";
import { uploadRouter } from "./web.js";

async function main() {
  const db = openDb(config.dbPath);
  const ro = openReadonly(config.dbPath);

  const app = express();
  app.set("trust proxy", true);
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  // ---- upload page (behind Authelia forward-auth at the reverse proxy)
  app.get(/^\/upload$/, (_req, res) => res.redirect(301, "/upload/"));
  app.use("/upload/", uploadRouter(db));

  // ---- MCP endpoint (OAuth bearer tokens from Authelia)
  const resourceUrl = new URL("/mcp", config.publicUrl);
  const mcpMiddleware: express.RequestHandler[] = [express.json({ limit: "15mb" })];

  if (config.auth.mode === "oidc") {
    if (!config.auth.issuer) throw new Error("OIDC_ISSUER is required (or AUTH_MODE=none for local development)");
    const meta = await discover(config.auth.issuer);
    app.use(
      mcpAuthMetadataRouter({
        oauthMetadata: meta as any,
        resourceServerUrl: resourceUrl,
        resourceName: "LUKB Finance MCP",
        scopesSupported: config.auth.requiredScopes.length ? config.auth.requiredScopes : undefined,
      } as any),
    );
    mcpMiddleware.unshift(
      requireBearerAuth({
        verifier: createVerifier(meta, resourceUrl.href),
        requiredScopes: config.auth.requiredScopes,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
      }),
    );
    console.log(`auth: OIDC via ${meta.issuer}`);
  } else {
    console.warn("auth: DISABLED (AUTH_MODE=none) — never expose this instance publicly");
  }

  app.post("/mcp", ...mcpMiddleware, async (req, res) => {
    const server = createMcpServer(db, ro);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("mcp error", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  app.all("/mcp", (_req, res) => res.status(405).set("allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));

  app.listen(config.port, config.host, () => {
    console.log(`lukb-finance listening on ${config.host}:${config.port} (public ${config.publicUrl})`);
    console.log(`  MCP:    ${resourceUrl.href}`);
    console.log(`  Upload: ${new URL("/upload/", config.publicUrl).href}`);
  });

  const shutdown = () => {
    db.close();
    ro.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
