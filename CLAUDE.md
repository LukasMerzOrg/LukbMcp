# LUKB Finance MCP — notes for Claude Code

- Stack: TypeScript (ESM, Node 22), MCP TS SDK v2 (`@modelcontextprotocol/server`, `/express`, `/node`), MCP Apps (`@modelcontextprotocol/ext-apps`), better-sqlite3, esbuild, vitest.
- Layout: `src/parsers` (bank formats), `src/importer.ts` (dedupe + rules), `src/rules.ts`, `src/services.ts` (queries used by tools and widgets), `src/mcp.ts` (all tools), `src/widgets/*` (browser code, bundled to IIFE and inlined into `ui://` resources), `src/web.ts` (upload page), `src/auth.ts` (OIDC resource server).
- Money is integer cents in the DB; tools take and return CHF numbers.
- Schema changes: append a new entry to `MIGRATIONS` in `src/db.ts`. Never edit an existing migration.
- Never commit real bank exports. Tests use the synthetic `test/fixtures/lukb-sample.csv`; regenerate it with `node scripts/make-fixture.mjs`.
- Checks before committing: `npm run typecheck && npm run build && npm test`.
