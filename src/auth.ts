import { OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { config } from "./config.js";

/**
 * Resource-server side of OAuth for claude.ai custom connectors, with Authelia
 * (or any OIDC provider) as the authorization server.
 *
 * - JWT access tokens (Authelia client option `access_token_signed_response_alg: RS256`)
 *   are verified locally against the issuer's JWKS.
 * - Opaque tokens are checked via RFC 7662 introspection when introspection
 *   credentials are configured.
 */
export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri?: string;
  introspection_endpoint?: string;
  registration_endpoint?: string;
  [k: string]: unknown;
}

export async function discover(issuer: string): Promise<Discovery> {
  const base = issuer.replace(/\/$/, "");
  for (const p of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]) {
    try {
      const res = await fetch(base + p);
      if (res.ok) return (await res.json()) as Discovery;
    } catch {
      /* try next */
    }
  }
  throw new Error(`OIDC discovery failed for ${issuer}`);
}

export function createVerifier(meta: Discovery, resourceUrl: string): OAuthTokenVerifier {
  const jwks = meta.jwks_uri ? createRemoteJWKSet(new URL(meta.jwks_uri)) : undefined;
  const audiences = config.auth.audiences.length
    ? config.auth.audiences
    : [resourceUrl, resourceUrl.replace(/\/$/, ""), `${resourceUrl.replace(/\/$/, "")}/mcp`, config.auth.clientId].filter(Boolean) as string[];
  const cache = new Map<string, { info: Awaited<ReturnType<OAuthTokenVerifier["verifyAccessToken"]>>; until: number }>();

  function checkSubject(claims: Record<string, unknown>) {
    const allowed = config.auth.allowedSubjects;
    if (!allowed.length) return;
    const ids = [claims.sub, claims.preferred_username, claims.username].filter(Boolean).map(String);
    if (!ids.some((i) => allowed.includes(i))) throw new OAuthError(OAuthErrorCode.InvalidToken, "Subject not allowed");
  }

  function toInfo(token: string, c: JWTPayload & Record<string, unknown>) {
    const aud = Array.isArray(c.aud) ? c.aud : c.aud ? [c.aud] : [];
    const resource = aud.find((a) => /^https?:\/\//.test(a));
    return {
      token,
      clientId: String(c.client_id ?? c.azp ?? "unknown"),
      scopes: typeof c.scope === "string" ? c.scope.split(" ").filter(Boolean) : Array.isArray(c.scp) ? (c.scp as string[]) : [],
      expiresAt: typeof c.exp === "number" ? c.exp : undefined,
      resource: resource ? new URL(resource) : undefined,
      extra: { sub: c.sub, username: c.preferred_username ?? c.username },
    };
  }

  async function introspect(token: string) {
    if (!meta.introspection_endpoint || !config.auth.introspectionClientId) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Opaque token and no introspection configured");
    }
    const basic = Buffer.from(`${encodeURIComponent(config.auth.introspectionClientId)}:${encodeURIComponent(config.auth.introspectionClientSecret ?? "")}`).toString("base64");
    const res = await fetch(meta.introspection_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}`, accept: "application/json" },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }),
    });
    if (!res.ok) throw new OAuthError(OAuthErrorCode.ServerError, `Introspection failed (${res.status})`);
    const c = (await res.json()) as Record<string, any>;
    if (!c.active) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token inactive");
    if (c.iss && c.iss.replace(/\/$/, "") !== meta.issuer.replace(/\/$/, "")) throw new OAuthError(OAuthErrorCode.InvalidToken, "Wrong issuer");
    checkSubject(c);
    return toInfo(token, c);
  }

  return {
    async verifyAccessToken(token: string) {
      const hit = cache.get(token);
      if (hit && hit.until > Date.now()) return hit.info;
      let info: ReturnType<typeof toInfo>;
      if (jwks && token.split(".").length === 3) {
        try {
          const { payload } = await jwtVerify(token, jwks, { issuer: [meta.issuer, meta.issuer.replace(/\/$/, "")], audience: audiences });
          checkSubject(payload as Record<string, unknown>);
          info = toInfo(token, payload as JWTPayload & Record<string, unknown>);
        } catch (e) {
          if (e instanceof OAuthError) throw e;
          throw new OAuthError(OAuthErrorCode.InvalidToken, `Invalid token: ${(e as Error).message}`);
        }
      } else {
        info = await introspect(token);
      }
      cache.set(token, { info, until: Math.min(Date.now() + 60_000, (info.expiresAt ?? 0) * 1000) });
      if (cache.size > 500) cache.clear();
      return info;
    },
  };
}
