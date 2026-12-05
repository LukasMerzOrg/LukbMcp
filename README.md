# finance-mcp

[![CI](https://github.com/LukasMerzOrg/finance-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LukasMerzOrg/finance-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted personal finance server that uses **Claude as its user interface**. It imports bank and credit card statements into a local SQLite database, categorises bookings with deterministic rules, tracks investments and mortgages, and exposes all of it to Claude through the [Model Context Protocol](https://modelcontextprotocol.io) (MCP) behind OAuth 2.1. You ask questions in plain language ("what did we spend on groceries in November?"), and Claude answers by calling typed tools or rendering interactive dashboards inside the chat. The data stays on your own server. Claude only sees what individual tool calls return.

## Features

- **Statement import** for Swiss e-banking formats: LUKB account statements (CSV), LUKB position exports for depots / pillar 3a / fund savings plans (CSV) and Viseca credit card statements (PDF). Files can be dropped into a Claude chat or onto a small upload page.
- **Integrity checks on every import:** duplicates are skipped via stable dedupe keys, the running balance is re-computed for account statements, and statement totals are reconciled for credit cards.
- **Rule-based categorisation first, LLM second.** Rules match payee, description, booking type, card or amount range. Claude handles what the rules miss and can turn its decisions into new rules. An optional local LLM (any OpenAI-compatible endpoint, such as Ollama) can pre-suggest categories for unattended uploads.
- **Transfer detection:** money moved between your own accounts, including credit card bill payments, is paired and excluded from spending, so nothing is counted twice.
- **Accounts beyond cash:** savings, credit cards, investment depots and pillar 3a (position snapshots, trades, cost basis), and mortgages (fixed / SARON tranches, rates, maturities, amortisation).
- **Analytics:** period summaries, savings rate (including money moved into investments and amortisation), fixed vs. variable vs. one-off spending, budget suggestions, subscription detection, net worth history, and a Monte Carlo net worth forecast.
- **MCP Apps widgets** that render inside Claude: a dashboard with drill-down and a categorisation review table.
- **Read-only SQL** tool for questions the predefined tools don't cover, served from a separate read-only connection.

## Architecture

```mermaid
flowchart LR
    subgraph Client
        C[Claude<br/>claude.ai / Desktop]
        B[Browser]
    end

    subgraph Edge["Reverse proxy (nginx)"]
        P["/mcp, /.well-known/*<br/>bearer token passthrough"]
        U["/upload/<br/>forward-auth"]
    end

    A[Authelia<br/>OIDC provider]

    subgraph Server["finance-mcp (Docker)"]
        M[MCP endpoint<br/>Streamable HTTP]
        V[Token verifier<br/>JWKS / introspection]
        W[Upload page]
        I[Importer<br/>parsers, dedupe, rules]
        DB[(SQLite)]
    end

    L[Optional local LLM<br/>OpenAI-compatible]

    C -- "1. OAuth 2.1 + PKCE" --> A
    C -- "2. tool calls + JWT" --> P --> M
    M --> V
    V -. JWKS .-> A
    M --> I
    B -- "statement upload" --> U
    U -. "session check" .-> A
    U --> W --> I
    I --> DB
    M -- "read-only connection" --> DB
    I -. "category suggestions" .-> L
```

| Path | Purpose |
|---|---|
| `src/parsers/` | One `StatementParser` per bank format (`lukb.ts`, `lukb-positions.ts`, `viseca.ts`) plus PDF-to-layout-text extraction |
| `src/importer.ts` | Dedupe, balance check, transfer pairing, rule application |
| `src/rules.ts` | Deterministic categorisation rules |
| `src/services.ts`, `src/analytics.ts` | Queries and calculations shared by tools and widgets |
| `src/mcp.ts` | All MCP tools and widget resources |
| `src/widgets/` | Browser code for the MCP Apps widgets, bundled with esbuild and inlined into `ui://` resources |
| `src/auth.ts` | OAuth resource server: discovery, JWT verification, introspection |
| `src/web.ts` | Upload page |
| `src/db.ts` | Schema and append-only migrations |

Money is stored as integer cents. Tools take and return CHF amounts.

## Security design

- **OAuth 2.1 with PKCE.** Claude's custom connector runs the authorization-code flow against an OIDC provider (Authelia in this setup) with `require_pkce: true` and `S256`. The server publishes RFC 9728 protected-resource metadata so the client can discover the authorization server.
- **The server is a pure resource server.** It never sees passwords or second factors. Access tokens are JWTs, verified locally against the issuer's JWKS, with checks on signature, issuer and audience (the MCP URL). Opaque tokens are supported via RFC 7662 introspection with a separate confidential client. Access can be restricted further with an Authelia authorization policy (for example two-factor for one user) or with a subject allow-list.
- **Forward-auth on `/upload/`.** The upload page sits behind the reverse proxy's Authelia forward-auth. As defence in depth, the app rejects upload requests that lack the `Remote-User` header set by the proxy. `/mcp` and the discovery documents are deliberately *not* behind forward-auth, because they use bearer tokens.
- **The data stays on the server.** The SQLite database lives in a Docker volume on your own host. There is no telemetry and no third-party API in the import path. The optional categorisation LLM is whatever endpoint you configure, typically a local Ollama.
- **Claude only sees tool results.** Claude has no direct database access. It sees the output of the tool calls it makes in a conversation. The free-form `query` tool runs on a separate connection opened with `readonly: true` and `PRAGMA query_only = ON`, and returns at most 500 rows.
- **No real data in the repository.** `*.csv` and `*.pdf` are git-ignored, and all test fixtures are synthetic and generated by scripts (`scripts/make-fixture.mjs`, `test/helpers/synthetic.ts`).

## MCP tools

34 model-facing tools, plus 6 helper tools that only the widgets can call (`visibility: ["app"]`).

**Import (6)**

| Tool | What it does |
|---|---|
| `import_statement` | Import a bank export from its raw text; the format is detected automatically |
| `list_imports` | Recent imports with counts and balance check result |
| `delete_import` | Undo an import and rebuild the affected balances |
| `list_inbox` | Files from the upload page that could not be imported automatically |
| `read_inbox_file` | Read such a file so Claude can extract positions or mortgage data |
| `mark_inbox_file` | Set an inbox file's status after processing |

**Categorise (12)**

| Tool | What it does |
|---|---|
| `review_transactions` | Interactive widget for uncategorised bookings, with suggestions and rule creation |
| `categorize` | Assign a category, optionally creating a rule for future imports |
| `list_categories` / `upsert_category` | Category tree with kinds and optional monthly budgets |
| `list_rules` / `upsert_rule` / `delete_rule` | Manage categorisation rules |
| `apply_rules` | Re-run rules over uncategorised or rule-categorised bookings |
| `match_transfers` | Pair transfers between your own accounts |
| `set_one_off` | Mark bookings as one-off or regular |
| `suggest_categories_local` | Ask the local LLM for suggestions (stored, not applied) |
| `accept_suggestions` | Apply stored suggestions above a confidence threshold |

**Analyse (8)**

| Tool | What it does |
|---|---|
| `show_dashboard` | Interactive dashboard: KPIs, cash flow, categories with drill-down, budgets, net worth, subscriptions |
| `summary` | Aggregate a period by category, parent, month, payee, account or kind |
| `list_transactions` | Search bookings |
| `balance_history` | End-of-day balances of an account |
| `net_worth` | Assets and liabilities per account |
| `forecast_net_worth` | Monte Carlo net worth projection |
| `suggest_budgets` | Median monthly spending per category as a budget proposal |
| `query` | Read-only SQL for anything else |

**Accounts, portfolio and mortgage (8)**

| Tool | What it does |
|---|---|
| `list_accounts` / `upsert_account` | Accounts with type and latest balance |
| `record_balance` | Manual balance snapshot, e.g. a savings account or property value |
| `record_holdings` | Position snapshot of a depot or 3a account |
| `record_trade` | Buys, sells, dividends, fees, deposits |
| `portfolio` | Positions, allocation, cost basis and flows |
| `upsert_mortgage_tranche` | Fixed, SARON or variable mortgage tranche |
| `mortgage_overview` | Weighted rate, expected vs. paid interest, upcoming maturities |

### Example prompts

The categories and seed rules are German (Swiss bank exports are German), so the prompts usually are too. Claude handles either language.

| Deutsch | English |
|---|---|
| *"Leg mein Privatkonto an."* | *"Create my checking account."* |
| *"Importier das."* (with a CSV attached) | *"Import this."* |
| *"Zeig mir die offenen Buchungen."* | *"Show me the uncategorised bookings."* |
| *"Zeig das Dashboard."* | *"Show the dashboard."* |
| *"Was haben wir im November für Lebensmittel ausgegeben?"* | *"What did we spend on groceries in November?"* |
| *"Wann läuft die Festhypothek aus?"* | *"When does the fixed-rate mortgage mature?"* |

## Quick start

### Local development

Requires Node.js 22.

```bash
npm install
npm run dev     # AUTH_MODE=none, no upload header check, http://localhost:8787
```

Connect any MCP client to `http://localhost:8787/mcp`; the upload page is at `http://localhost:8787/upload/`. Authentication is off in dev mode, so never expose that instance.

Checks (the same ones CI runs):

```bash
npm run lint && npm run typecheck && npm run build && npm test
```

### Docker Compose

```bash
cp .env.example .env              # set PUBLIC_URL, OIDC_ISSUER, OIDC_CLIENT_ID
# adjust the volume path in docker-compose.yml if you are not on Unraid
docker compose up -d --build      # or pull ghcr.io/lukasmerzorg/finance-mcp:latest
```

The database ends up at `/data/finance.db` inside the container, which is `/mnt/user/appdata/finance-mcp` on the host by default.

<details>
<summary><b>Migrating an install from the old name (<code>lukb-finance</code>)</b></summary>

The image, compose service, container and data directory were renamed. The database schema is unchanged.

```bash
docker compose down                     # stops the old lukb-finance container
mv /mnt/user/appdata/lukb-finance /mnt/user/appdata/finance-mcp
git pull                                # new docker-compose.yml
docker compose pull && docker compose up -d
```

The image is now `ghcr.io/lukasmerzorg/finance-mcp`. The old `lukbmcp` tag no longer receives updates. The connector URL, OAuth client and widget URIs are unchanged, so nothing needs to change in Claude.
</details>

### Authelia (OIDC provider)

Claude's custom connectors use OAuth. Authelia doesn't support dynamic client registration, so register a static client and enter its ID and secret in Claude's connector settings (*Advanced settings*). Requires Authelia ≥ 4.39 for JWT access tokens and `requested_audience_mode`.

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: 'claude-finance'
        client_name: 'Claude · Finance MCP'
        client_secret: '$pbkdf2-sha512$...'          # authelia crypto hash generate pbkdf2
        public: false
        authorization_policy: 'finance_only_alice'
        redirect_uris:
          - 'https://claude.ai/api/mcp/auth_callback'
          - 'https://claude.com/api/mcp/auth_callback'
        audience:
          - 'https://finance.example.com/mcp'
        requested_audience_mode: 'implicit'         # always put the MCP URL into `aud`
        scopes: ['openid', 'profile', 'offline_access']
        grant_types: ['authorization_code', 'refresh_token']
        response_types: ['code']
        require_pkce: true
        pkce_challenge_method: 'S256'
        access_token_signed_response_alg: 'RS256'   # JWT access tokens, verified locally via JWKS
        token_endpoint_auth_method: 'client_secret_post'
    authorization_policies:
      finance_only_alice:                           # Authelia's sub is an opaque UUID; a policy is simpler than OIDC_ALLOWED_SUBJECTS
        default_policy: 'deny'
        rules:
          - policy: 'two_factor'
            subject: 'user:alice'
```

If Authelia is served under a path (`server.address: tcp://0.0.0.0:9091/authelia`), the issuer includes it: `OIDC_ISSUER=https://auth.example.com/authelia`. To keep opaque access tokens instead, leave out `access_token_signed_response_alg` and register a second confidential client for introspection (`OIDC_INTROSPECTION_CLIENT_ID`, `OIDC_INTROSPECTION_CLIENT_SECRET`).

### Reverse proxy (SWAG / nginx)

```nginx
server {
    listen 443 ssl;
    server_name finance.*;
    include /config/nginx/ssl.conf;
    include /config/nginx/authelia-server.conf;

    location /upload/ {                        # browser: behind forward-auth
        include /config/nginx/authelia-location.conf;
        include /config/nginx/proxy.conf;
        proxy_pass http://HOST_IP:8787;
    }
    location ~ ^/(mcp|\.well-known/) {         # Claude: bearer tokens, no forward-auth
        include /config/nginx/proxy.conf;
        client_max_body_size 20m;
        proxy_pass http://HOST_IP:8787;
    }
    location / { return 404; }
}
```

### Connect Claude

*Settings → Connectors → Add custom connector*, URL `https://finance.example.com/mcp`. Under *Advanced settings*, enter the OAuth client ID `claude-finance` and its secret.

## Investments and mortgages

Depot and mortgage statements vary a lot between banks (often PDF), so apart from the LUKB position export they don't go through a fixed parser. Drop them on the upload page or into the chat. Claude reads them (`list_inbox`, `read_inbox_file`) and records structured data with `record_holdings`, `record_trade`, `upsert_mortgage_tranche` and `record_balance`. Mortgage interest and amortisation bookings on the checking account are categorised separately. `mortgage_overview` compares the interest actually paid with the expected interest and flags tranches maturing within 12 months.

## Categories and rules

- Category kinds: `expense`, `income`, `transfer` (excluded from spending), `investment`, `mortgage_interest` (counted as spending), `mortgage_amortization` (counted as saving), `ignore`.
- Rules match on payee, description, raw type or card (last 4 digits), with an optional direction, amount range and account. The lowest priority number wins. Rules created by Claude use priority 50 and the generic seed rules use 100.
- Rules never overwrite a category that was set by hand or by Claude.

## Adding a bank format

Each format is a `StatementParser` (`src/parsers/types.ts`):

```ts
export interface StatementParser {
  id: string;
  label: string;
  detect(text: string): boolean;   // recognise the file
  parse(text: string): ParseResult; // transactions or holdings, plus optional balance check
}
```

1. Add `src/parsers/<bank>.ts`. `detect` should look for header lines or fixed phrases, and `parse` returns `ParsedTransaction`s with amounts in signed cents (negative = debit) and ISO dates. Fill `balanceCheck` and `closingBalance` if the format carries balances. The importer then verifies the running balance and records snapshots.
2. Register it in `src/parsers/index.ts`.
3. Add a synthetic fixture under `test/fixtures/` and a test next to `test/lukb.test.ts`. Never commit a real export.

PDF statements go through `pdfToLayoutText` (`src/parsers/pdf.ts`) first, which keeps the column layout so the parser can split on runs of spaces (see `viseca.ts`).

## Roadmap

- **ISO 20022 camt.053 / camt.054** import, which most Swiss banks offer and which would make the importer bank-independent.
- Parsers for further Swiss banks and card issuers (PostFinance, Swisscard, Cembra).
- Structured parsing of depot statements instead of extraction by Claude.

## License

[MIT](LICENSE)
