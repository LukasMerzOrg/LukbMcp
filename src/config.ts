import path from "node:path";

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function list(name: string): string[] {
  return (env(name) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const dataDir = env("DATA_DIR", path.resolve("data"))!;

export const config = {
  port: Number(env("PORT", "8787")),
  host: env("HOST", "0.0.0.0")!,
  dataDir,
  dbPath: env("DB_PATH", path.join(dataDir, "finance.db"))!,
  inboxDir: env("INBOX_DIR", path.join(dataDir, "inbox"))!,

  /** Public base URL of this server, e.g. https://finance.example.com */
  publicUrl: env("PUBLIC_URL", "http://localhost:8787")!,

  auth: {
    /** "oidc" (production) or "none" (local development only). */
    mode: (env("AUTH_MODE", "oidc") as "oidc" | "none"),
    /** OIDC issuer, e.g. https://auth.example.com */
    issuer: env("OIDC_ISSUER"),
    /** Accepted `aud` values. Defaults to the MCP resource URL and the client id. */
    audiences: list("OIDC_AUDIENCES"),
    clientId: env("OIDC_CLIENT_ID"),
    /** Credentials used for RFC 7662 introspection of opaque tokens. */
    introspectionClientId: env("OIDC_INTROSPECTION_CLIENT_ID"),
    introspectionClientSecret: env("OIDC_INTROSPECTION_CLIENT_SECRET"),
    /** Optional allow-list of `sub` / `preferred_username` values. */
    allowedSubjects: list("OIDC_ALLOWED_SUBJECTS"),
    requiredScopes: list("OIDC_REQUIRED_SCOPES"),
    /** Scopes advertised to clients (RFC 9728 scopes_supported) — must be allowed on the OIDC client. */
    scopes: list("OIDC_SCOPES").length ? list("OIDC_SCOPES") : ["openid", "profile", "offline_access"],
  },

  upload: {
    /**
     * Header set by the reverse proxy after forward-auth (Authelia sets
     * Remote-User). When set, upload requests without it are rejected, so the
     * page is never usable if the container is exposed without the proxy.
     */
    requireHeader: env("UPLOAD_REQUIRE_HEADER", "Remote-User"),
    maxBytes: Number(env("UPLOAD_MAX_BYTES", String(10 * 1024 * 1024))),
  },

  /** Optional local LLM (OpenAI-compatible, e.g. Ollama or Open WebUI). */
  llm: {
    baseUrl: env("LLM_BASE_URL"),
    apiKey: env("LLM_API_KEY"),
    model: env("LLM_MODEL", "qwen3.6"),
    /** Run the LLM automatically on imports from the upload page. */
    autoSuggest: env("LLM_AUTO_SUGGEST", "true") === "true",
    timeoutMs: Number(env("LLM_TIMEOUT_MS", "120000")),
  },
};

export type Config = typeof config;
