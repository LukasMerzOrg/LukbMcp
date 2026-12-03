# LUKB Finance MCP

Self-hosted personal finance store, built to run headless on Unraid. **Claude is the frontend.**

- **Import** LUKB e-banking exports (Kontoauszug CSV, Positionen CSV) and Viseca credit card statements (PDF). You can drop them into a Claude chat or onto a small upload page. Duplicates are skipped, and every import is checked (running balance for LUKB, statement totals for Viseca).
- **Dashboard** (MCP App): KPIs for the last complete month and the rolling 12 months, savings rate incl. money moved into depot / 3a / mortgage, fixed vs. variable vs. one-off spending, drill-down into every category down to single bookings (mark them one-off right there), budgets with pace, net worth over time, detected subscriptions and recurring payments, and a data-freshness check per account.
- **Credit cards**: import the Viseca PDFs into a `credit_card` account. The bill payment from the checking account (LSV) and the card-side payment are paired as *Umbuchung*, so the card bookings carry the real spending and nothing is counted twice.
- **Categorise** with rules first. Claude handles the rest on your subscription, with no API costs, and turns decisions into rules. A local LLM (Qwen via any OpenAI-compatible endpoint) can pre-suggest categories for unattended uploads.
- **Accounts:** checking, savings, credit card, **investment depots / 3a** (position snapshots, trades) and **mortgages** (tranches: fixed / SARON, rate, maturity, amortisation).
- **MCP server** (Streamable HTTP, OAuth via Authelia) with 28 model-facing tools, plus **MCP Apps widgets** that render inside Claude: a dashboard and a categorisation review table.
- Read-only SQL `query` tool for any question the predefined tools don't cover.

```
LUKB CSV ──► Claude chat ─────────┐
         └─► /upload/ (Authelia) ─┤
                                  ▼
                MCP server (Docker on Unraid) ──► SQLite (/data/finance.db)
                     ▲        │
   claude.ai ◄── ui:// widgets┘    optional: Qwen (OpenAI-compatible) for suggestions
```

## Quick start (local)

```bash
npm install
npm run dev          # AUTH_MODE=none, upload header check off, http://localhost:8787
npm test
```

## Deploy on Unraid

1. Build the image: CI pushes `ghcr.io/lukasmerzorg/lukbmcp:latest` from the self-hosted runners. Locally you can run `docker compose build` instead.
2. Copy `.env.example` to `.env` and fill it in. The data lives in `/mnt/user/appdata/lukb-finance`, which is covered by the appdata backup.
3. Run `docker compose up -d`.

### Authelia (OIDC provider)

Claude's custom connectors use OAuth. Authelia doesn't support dynamic client registration, so you register a static client and enter its ID and secret in Claude's connector settings (*Advanced settings*).

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: 'claude-finance'
        client_name: 'Claude · Finance MCP'
        client_secret: '$pbkdf2-sha512$...'          # authelia crypto hash generate pbkdf2
        public: false
        authorization_policy: 'finance_only_alice'   # see authorization_policies below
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
```

Restrict the client to your user (Authelia's `sub` is an opaque UUID, so this is simpler than `OIDC_ALLOWED_SUBJECTS`):

```yaml
identity_providers:
  oidc:
    authorization_policies:
      finance_only_alice:
        default_policy: 'deny'
        rules:
          - policy: 'two_factor'
            subject: 'user:alice'
```

If Authelia is served under a path (`server.address: tcp://0.0.0.0:9091/authelia`), the issuer includes it: `OIDC_ISSUER=https://auth.example.com/authelia`. JWT access tokens and `requested_audience_mode` need Authelia ≥ 4.39.

If you'd rather keep opaque access tokens, leave out `access_token_signed_response_alg`. Then register a second confidential client for introspection and set `OIDC_INTROSPECTION_CLIENT_ID` and `OIDC_INTROSPECTION_CLIENT_SECRET`.

### SWAG (nginx)

`/mcp` and the OAuth discovery documents must **not** sit behind forward-auth, because Claude authenticates with bearer tokens. The upload page **must** sit behind it. As defense in depth, the app rejects upload requests that are missing the `Remote-User` header.

```nginx
server {
    listen 443 ssl;
    server_name finance.*;
    include /config/nginx/ssl.conf;
    include /config/nginx/authelia-server.conf;

    location /upload/ {
        include /config/nginx/authelia-location.conf;
        include /config/nginx/proxy.conf;
        proxy_pass http://UNRAID_IP:8787;
    }
    location ~ ^/(mcp|\.well-known/) {
        include /config/nginx/proxy.conf;
        client_max_body_size 20m;
        proxy_pass http://UNRAID_IP:8787;
    }
    location / { return 404; }
}
```

### Claude

Go to *Settings → Connectors → Add custom connector*:
- URL: `https://finance.example.com/mcp`
- Advanced settings: OAuth Client ID `claude-finance` plus the client secret

Then, in a chat:
- *"Leg mein LUKB Privatkonto an"*: creates the account (`upsert_account`). Do this once.
- Drop the CSV: *"Importier das"* imports it, and *"Zeig mir die offenen Buchungen"* opens the review widget.
- *"Zeig das Dashboard"*, *"Was haben wir im November für Lebensmittel ausgegeben?"*, *"Wann läuft die Festhypothek aus?"*

## Investments & mortgages

LUKB depot and mortgage exports vary (often PDF), so they don't go through a fixed parser. Drop them on the upload page or in the chat. Claude reads them (`list_inbox` / `read_inbox_file`) and records structured data:

| What | Tool |
|---|---|
| Depot / 3a positions (snapshot per date) | `record_holdings` |
| Buys, sells, dividends, fees | `record_trade` |
| Mortgage tranches (fixed / SARON / variable) | `upsert_mortgage_tranche` |
| Any other balance (savings, property value) | `record_balance` |
| Overview | `portfolio`, `mortgage_overview`, `net_worth` |

Mortgage interest and amortisation payments in the checking account are categorised as `Hypothek/Zins` and `Hypothek/Amortisation`. `mortgage_overview` compares the interest actually paid with the expected interest and flags tranches maturing within 12 months.

## Categories & rules

- Category kinds: `expense`, `income`, `transfer` (excluded from spending), `investment`, `mortgage_interest` (counted as spending), `mortgage_amortization` (counted as saving), `ignore`.
- Rules match on payee, description, raw type or card (last 4 digits), with an optional direction, amount range and account. The lowest priority number wins. Claude-made rules use priority 50 and the generic seed rules use 100.
- Rules never overwrite a category that you or Claude set by hand.
- `Kreditkarte (Abrechnung)` counts as spending until you import card statements. After that, switch it to `transfer` (`upsert_category`) to avoid double counting.

## Adding another bank format

Implement `StatementParser` in `src/parsers/` (with `detect` and `parse`) and add it to `src/parsers/index.ts`. A camt.053 parser would be a good next step if LUKB offers that export.

## Privacy

Real exports never belong in this repo: `*.csv` and `*.pdf` are git-ignored except for the synthetic test fixtures. The database stays on your server, and Claude only sees what tool calls return.
