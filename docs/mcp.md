# MCP endpoint for agents

Hinomi can serve a read only [MCP](https://modelcontextprotocol.io) endpoint, so a coding agent such as Claude Code or Codex can ask which deployed repos carry which advisories, and which packages to bump. A typical use: a coordinator agent calls `list_repos`, then starts one dependency update session per repo, most urgent first, and each session calls `repo_findings` to see what to bump and to which version.

It is off by default. No tool changes Hinomi: nothing marks findings, starts scans or dispatches fix runs.

## Setup

1. Open Settings, Agents.
2. Press **Generate token**. The token (`hinomi_mcp_` and 43 more characters) is shown once; copy it.
3. Turn on **Serve the MCP endpoint**.
4. Add the endpoint to your agent. Use the address you open Hinomi at, for example `https://hinomi.example.dev`.

Both agents read the token from the `HINOMI_MCP_TOKEN` environment variable, so it never sits in a command line (and your shell history) or in a config file. Set it at a silent prompt and paste the token there:

```sh
read -rs HINOMI_MCP_TOKEN && export HINOMI_MCP_TOKEN
```

In PowerShell: `$env:HINOMI_MCP_TOKEN = Read-Host -MaskInput`. To have it in every session, load it from your password manager's CLI or a file only you can read in your shell profile, rather than writing the token into the profile in clear.

Claude Code expands `${VAR}` in the `headers` of an MCP server config. Add the server to `.mcp.json` in your project:

```json
{
  "mcpServers": {
    "hinomi": {
      "type": "http",
      "url": "https://hinomi.example.dev/mcp",
      "headers": { "Authorization": "Bearer ${HINOMI_MCP_TOKEN}" }
    }
  }
}
```

Avoid `claude mcp add ... --header "Authorization: Bearer <token>"`: the token would end up in your shell history and in `~/.claude.json`. Start Claude Code from a shell that has the variable; when it is missing, `claude mcp list` and `/mcp` warn and name it.

Codex reads `bearer_token_env_var`. Add the server to `~/.codex/config.toml` (or a trusted project's `.codex/config.toml`):

```toml
[mcp_servers.hinomi]
url = "https://hinomi.example.dev/mcp"
bearer_token_env_var = "HINOMI_MCP_TOKEN"
```

Settings, Agents shows the prompt and both configs with your address filled in. They never contain the token.

## Where it can be reached

`/mcp` is on the main port, next to the UI, and needs the same protection: reach it over Tailscale or through your protected proxy, never expose it on its own. It is not served on `HINOMI_WEBHOOK_PORT`.

- **Tailscale**: nothing to do. Agents on a tailnet device reach `http://<tailnet-address>:3000/mcp` or your `tailscale serve` HTTPS address like the browser does.
- **Cloudflare Access**: Access asks for a browser login, which a command line agent cannot do. Give the agent a [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) and an Access policy with the Service Auth action for that token, and send its two headers next to the bearer token (Claude Code: add `"CF-Access-Client-Id": "${CF_ACCESS_CLIENT_ID}"` and `"CF-Access-Client-Secret": "${CF_ACCESS_CLIENT_SECRET}"` to `headers`, read from the environment like the token; Codex: `env_http_headers` in the same table). Keep the policy scoped to the `/mcp` path if you can. Hinomi does not exempt `/mcp` from anything and has no bypass of its own: it never decides access from the Cloudflare headers, it only reports them.

## Token handling

- Hinomi stores only the SHA-256 of the token, in the settings table. The token is 256 random bits, so the hash cannot be turned back into it, and it needs no `HINOMI_SECRET_KEY`.
- A request token is hashed and compared to the stored hash in constant time.
- **Rotate token** makes a new one; the old token is refused at once. **Revoke** removes it; every request is refused until a new one is generated. Turning the endpoint off keeps the token.
- The token is never logged and never returned again. Treat it like a password: keep it in your agent's config or a secret store, not in a shared repo.

## What is checked on each request

In this order:

1. Off: `404` with the same body as any unknown route, token or not.
2. An `Origin` header (sent by browsers, not by command line agents) must be this Hinomi's own public address (Settings, Notifications, Public address), with the same scheme, host and port: `http://` instead of `https://`, or another port on the same name, does not match. Any other origin, including `null`, gets `403`. No `Origin` passes on to the token check. This keeps a web page from driving the endpoint through your browser. Before any of this, the [Host allowlist](access.md#allowed-hosts-dns-rebinding) refuses a name Hinomi is not known by with `421`.
3. An address with 10 failed attempts in the last 15 minutes gets `429` with `Retry-After` until its window ends, a right token included. The address is the socket peer, or the forwarded client behind a proxy listed in `HINOMI_TRUSTED_PROXIES` (see [access.md](access.md)). Global IPv6 addresses (`2000::/3`) count per `/64`, since one host usually holds a whole `/64` and could otherwise pick a fresh address for every guess. Every other IPv6 address counts on its own: Tailscale (`fd7a:115c:a1e0::/48`, where all nodes of a tailnet share one `/64`), other unique local and link local addresses, so one stale agent never locks out the rest of the tailnet. IPv4-mapped addresses count as the IPv4 address. Behind a proxy that is not listed there, every client shares the proxy's address, so one client's failures hold back the others too.
4. A missing or wrong `Authorization: Bearer` token gets `401` with `WWW-Authenticate: Bearer realm="hinomi"` (plus `error="invalid_token"` when a token was sent). The failure counts toward the limit above.

Settings, Agents shows when a valid token was last used (written at most once a minute) and how many requests were refused since the server started (any of the checks above). The server log has one line a minute at most for refused requests, with the reason and the address, never the token.

## Transport

Streamable HTTP, stateless: every request is served by a fresh server instance, so there is no session to keep and `GET` and `DELETE` answer `405`. Both the 2025 protocol revisions (with the `initialize` handshake) and 2026-07-28 are served. Request bodies are capped at 64 KiB. Hinomi has no OAuth: `/.well-known/oauth-*` answers `404`.

## Tools

Every tool returns its result twice: as JSON text and as `structuredContent`. The main lists (`repos` of `list_repos`, `findings` of `repo_findings`) are paged with `limit`, `offset` and `nextOffset` (null on the last page). Every other list in a result is capped: 200 `packages`, 50 `deployments`, 50 `sources`, 20 `history` events, and 50 entries for the lists of one finding or package (advisories, lockfiles, versions, the dependency path, plan steps, CVE ids, aliases, vulnerable ranges, and each list in guard evidence). An object with a capped list has `truncated`, naming each cut list with its full length, for example `"truncated": { "packages": 312 }`; an object with nothing cut has no `truncated`.

"Actionable" means an advisory finding that is not fixed, not dismissed upstream, not already patched in the lockfile, and not snoozed or accepted while that decision is in force. "Exposed" means actionable, critical or high, in a runtime dependency, on a public deployment. Severity is Hinomi's effective severity: an advisory with no score counts as moderate.

No result holds a token, secret, webhook URL or source credential. Sources appear only with their kind, name and health.

### `overview`

No input. Counts of actionable and exposed findings by severity, how many repos have exposed ones, findings on deployments without a repo (image scan), the last scan and the current scan status, and every source's health.

```json
{
  "exposed": { "critical": 2, "high": 1, "moderate": 0, "low": 0, "total": 3, "repos": 1 },
  "actionable": { "critical": 4, "high": 2, "moderate": 2, "low": 1, "total": 9 },
  "withoutRepo": { "actionable": 0, "exposed": 0 },
  "repos": 3,
  "deployments": 3,
  "lastScan": { "id": 12, "status": "succeeded", "trigger": "scheduled", "startedAt": "2026-12-02T06:00:00.000Z", "finishedAt": "2026-12-02T06:01:10.000Z" },
  "scan": { "state": "idle", "lastScanAt": "2026-12-02T06:01:10.000Z", "nextScanAt": "2026-12-02T12:00:00.000Z" },
  "sources": [{ "kind": "coolify", "name": "main", "status": "ok", "lastOkAt": "2026-12-02T06:01:00.000Z", "lastErrorAt": null, "lastError": null }]
}
```

### `list_repos`

| Input | Default | |
|---|---|---|
| `minSeverity` | `low` | `critical`, `high`, `moderate` or `low`: the lowest severity counted |
| `exposedOnly` | `false` | Count only exposed findings, and list only repos that have one |
| `ecosystem` | none | Count only advisories of one ecosystem (`npm`, `cargo`, ...) |
| `limit` | 20 | 1 to 100 |
| `offset` | 0 | |

Repos with at least one matching finding, most urgent first: exposed critical, exposed high, known exploited (KEV), highest EPSS, then critical, high, moderate and low, then by name. KEV and EPSS are only known for image scan findings that Coolify reports; for the others they count as unknown.

```json
{
  "total": 3, "offset": 0, "limit": 20, "nextOffset": null,
  "repos": [
    {
      "repo": { "id": 1, "owner": "kestrel-co", "name": "storefront", "fullName": "kestrel-co/storefront", "defaultBranch": "main", "archived": false, "lastScannedAt": "2026-12-02T06:01:00.000Z" },
      "exposed": { "critical": 2, "high": 1, "moderate": 0, "low": 0, "total": 3 },
      "findings": { "critical": 2, "high": 1, "moderate": 2, "low": 1, "total": 6 },
      "kev": 0,
      "maxEpss": null,
      "ecosystems": ["npm"],
      "packageCount": 3,
      "deployments": [{ "id": 1, "name": "storefront-web", "kind": "application", "reach": "public", "status": "running:healthy" }],
      "fixPlan": { "scanRunId": 12, "createdAt": "2026-12-02T06:01:10.000Z", "safeSteps": 2, "riskySteps": 0, "findingsCleared": 5, "packagesWithoutFix": 1 },
      "activeFixRun": null
    }
  ]
}
```

`activeFixRun` is a fix run Hinomi already has in progress for the repo (`{ id, state, branch, prUrl }`): skip the repo or work with that branch.

### `repo_findings`

| Input | Default | |
|---|---|---|
| `repoId` or `repo` | required | The id from `list_repos`, or `owner/name` |
| `minSeverity` | `low` | |
| `exposedOnly` | `false` | |
| `includeDev` | `true` | Include dev dependencies |
| `limit` | 50 | 1 to 200 |
| `offset` | 0 | |

The repo, its deployments, its latest fix plan summary, the findings most urgent first (paged), and `packages`: every matching finding folded per package, which is the list of bumps to make. `packages` covers every matching finding, not only the page, up to 200 packages.

```json
{
  "repo": { "id": 1, "owner": "kestrel-co", "name": "storefront", "fullName": "kestrel-co/storefront", "defaultBranch": "main", "archived": false, "lastScannedAt": "2026-12-02T06:01:00.000Z" },
  "deployments": [{ "id": 1, "name": "storefront-web", "kind": "application", "reach": "public", "status": "running:healthy" }],
  "fixPlan": { "scanRunId": 12, "createdAt": "2026-12-02T06:01:10.000Z", "summary": { "findings": { "total": 6, "cleared": 5 }, "steps": { "safe": 2, "risky": 0 }, "unfixed": 1 } },
  "total": 6, "offset": 0, "limit": 50, "nextOffset": null,
  "packages": [
    {
      "ecosystem": "npm", "name": "kestrel-http", "installed": ["2.0.0"], "worstSeverity": "critical", "exposed": true,
      "findings": 3, "advisories": ["GHSA-http1-aaaa-0001", "GHSA-http2-aaaa-0002", "GHSA-http3-aaaa-0003"],
      "fixAvailable": true, "planTarget": { "to": "2.1.0", "level": "minor", "risk": "safe", "lockfile": "pnpm-lock.yaml" },
      "lockfiles": ["pnpm-lock.yaml"], "relationship": "direct"
    }
  ],
  "findings": [
    {
      "id": 41,
      "advisory": { "key": "GHSA-http1-aaaa-0001", "ghsaId": "GHSA-http1-aaaa-0001", "cveIds": ["CVE-2026-0001"], "summary": "Request smuggling in kestrel-http", "url": "https://github.com/advisories/GHSA-http1-aaaa-0001" },
      "severity": "critical", "cvssScore": 9.1, "kev": null, "epss": null, "exposed": true, "tier": "exposed",
      "package": { "ecosystem": "npm", "name": "kestrel-http" },
      "installedVersion": "2.0.0", "fixedVersion": "2.0.1", "noFix": false,
      "planTarget": { "to": "2.1.0", "level": "minor", "risk": "safe", "lockfile": "pnpm-lock.yaml" },
      "planBlocker": null,
      "lockfiles": ["pnpm-lock.yaml"], "relationship": "direct", "dependencyPath": ["kestrel-http"], "scope": "runtime",
      "deployments": ["storefront-web"], "state": "open"
    }
  ]
}
```

`fixedVersion` is the advisory's first patched version; `planTarget` is the version the repo's fix plan picked, which clears every finding of the package and has no known advisory of its own (see [api.md](api.md#fix-plans)). `planBlocker` is `no_patch` when the plan found no version that clears the finding. `relationship` is `direct`, `transitive` or `unknown`, from the plan or the lockfile path.

### `finding`

Input: `id`. One finding in full, also when it is not actionable (`actionable` and `exposed` say so): the advisory with its description (cut at 4000 characters), aliases, CVSS vector and vulnerable ranges; `factors` and `rank`; the dependency chain and lockfiles; the guard or image scan evidence; the steps and unfixed entries of the repo's latest fix plan that cover it; the repo's latest fix run; and the last 20 history events.

```json
{
  "id": 41, "kind": "advisory", "state": "open", "actionable": true, "exposed": true, "tier": "exposed",
  "factors": { "severity": "critical", "runtime": true, "deployed": true, "public": true },
  "repo": { "id": 1, "fullName": "kestrel-co/storefront", "defaultBranch": "main" },
  "advisory": { "key": "GHSA-http1-aaaa-0001", "cveIds": ["CVE-2026-0001"], "packageName": "kestrel-http", "severity": "critical", "vulnerableRanges": ["< 2.0.1"], "firstPatchedVersion": "2.0.1" },
  "kev": null, "epss": null, "installedVersion": "2.0.0",
  "dependency": { "scope": "runtime", "relationship": "direct", "lockfiles": ["pnpm-lock.yaml"], "path": ["kestrel-http"] },
  "fixPlan": { "scanRunId": 12, "steps": [{ "order": 1, "packageName": "kestrel-http", "from": ["2.0.0"], "to": "2.1.0", "risk": "safe" }], "unfixed": [] },
  "latestFixRun": null,
  "history": [{ "type": "opened", "toState": "open", "at": "2026-11-30T06:01:00.000Z" }]
}
```

Some fields are left out of the examples above for length. A tool called with a repo or finding that does not exist returns a tool error that says what to call instead.
