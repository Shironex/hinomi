# Access status

Hinomi has no login yet, so it must sit behind something that has one: Tailscale or Cloudflare Access. On every page load the SPA asks `GET /api/access` how the current request reached the server and shows the answer in the top bar, in onboarding and under Settings, Access.

| State | Shown as | When |
|---|---|---|
| `cloudflare_access`, verified | Protected by Cloudflare Access (with the email) | The `Cf-Access-Jwt-Assertion` token passed the checks below |
| `tailscale` | Protected by Tailscale (with the login when known) | Identity headers from `tailscale serve`, or a client address in `100.64.0.0/10` or `fd7a:115c:a1e0::/48` |
| `cloudflare_access`, not verified | Amber: header seen, not verified | The token is there, but no team domain and audience are set, or the signing keys could not be fetched |
| `public` | Red, on every page | The client address is public and nothing above matched |
| `unknown` | Amber: the old warning, with the address Hinomi saw | Loopback, a LAN or Docker bridge address, or no address |

They are checked in that order. The answer is per request: two people on different paths can see different states.

The one route meant to be public is the optional [GitHub webhook](github-webhook.md) receiver, `POST /api/github/webhook`. It does not use the access status at all: it answers only deliveries signed with its secret, and 404 while it is off. Expose that path alone (or the `HINOMI_WEBHOOK_PORT` listener, which serves nothing else), never the whole server.

The optional [MCP endpoint](mcp.md) at `/mcp` is not meant to be public. It checks a bearer token of its own, but it does not use the access status either: keep it behind the same Tailscale or Cloudflare Access protection as the UI.

## What Hinomi trusts

- The client address is the TCP peer of the socket. `X-Forwarded-For` and `CF-Connecting-IP` are ignored unless the peer is listed in `HINOMI_TRUSTED_PROXIES`, since anyone can send them.
- `Tailscale-User-Login` is believed only from loopback (where `tailscale serve` connects from) or a trusted proxy. A tailnet client that sends it itself still shows as Tailscale, without a login.
- A `Cf-Access-Jwt-Assertion` token that fails verification is ignored, so a forged token from a public address still shows as public. Without verification set up the header is reported as seen but not verified, never as protected.

## Host names and cross-site requests

Without a login, the network position is the only lock, so two checks keep a web page you visit elsewhere from using your browser as the key. Both answer in the API's normal error shape (see [api.md](api.md#conventions)).

### Allowed hosts (DNS rebinding)

A DNS rebinding page is served from a name its author controls, which then resolves to your Hinomi; the browser sends that name as the `Host` header and treats Hinomi's answers as the page's own. So Hinomi answers only Host names it is known by, and refuses the others with `421` and the code `host_not_allowed`, on every route (UI, `/api`, `/mcp`) except the two webhook receivers. Those are called by GitHub and the webhook runner by your public tunnel or funnel name and check a signature of their own.

Allowed without a setting:

| Host | Why it is safe |
|---|---|
| Any IP literal (`100.64.0.5:3000`, `[fd7a:115c:a1e0::1]`) | Rebinding needs a DNS name. A browser that sends an IP literal really dialed that address. |
| `localhost`, `*.localhost` | Browsers resolve these to loopback themselves. |
| A single label name (`hinomi`, a MagicDNS short name, a LAN host name) | It resolves only through your local search domain, which a website does not control. |
| `*.ts.net` (MagicDNS and `tailscale serve` names) | Only Tailscale writes that zone. A tailnet name resolves only inside its tailnet, and a public Funnel name serves only HTTPS on fixed ports, so a page rebound to your server fails the browser's TLS name check before it reads anything. |
| The host of the public address under Settings, Notifications | It is your own name. |

Also passed without a look at the Host: requests from a proxy listed in `HINOMI_TRUSTED_PROXIES` (a reverse proxy routes by Host before it forwards anything; a proxy that forwards every Host to Hinomi should not be listed), and requests with a Cloudflare Access token that verifies (only Cloudflare's edge adds one, a rebinding page reaches the server directly).

Any other name needs `HINOMI_ALLOWED_HOSTS`, comma separated. The Host check ignores the port, `*.` allows every subdomain, and `*` turns the check off. An entry that is not a host name (a URL with a scheme, a path) stops Hinomi at startup with an error naming it:

```sh
# A LAN name and a reverse proxy domain
HINOMI_ALLOWED_HOSTS=hinomi.home.example,*.lan.example.dev
```

- **Tailscale by IP and port** (`http://100.x.y.z:3000`): nothing to do.
- **MagicDNS** (`http://hinomi:3000`, `https://hinomi.<tailnet>.ts.net`): nothing to do.
- **A LAN name** (`hinomi.home.example`, `nas.local`): add it to `HINOMI_ALLOWED_HOSTS`.
- **A reverse proxy or tunnel host** (`hinomi.example.dev`): set it as the public address under Settings, Notifications, or list the proxy in `HINOMI_TRUSTED_PROXIES`, or add the name to `HINOMI_ALLOWED_HOSTS`.
- **Cloudflare Access**: with `HINOMI_CF_ACCESS_TEAM_DOMAIN` and `HINOMI_CF_ACCESS_AUD` set, verified requests pass. Without them, set the public address or `HINOMI_ALLOWED_HOSTS`.

Every refused name is logged once per start, as `access: refused a request for a Host Hinomi is not known by ... add it to HINOMI_ALLOWED_HOSTS` with the `host`. If you see your own name there, add it.

### Cross-site writes

A page on another site can send a form post or a body-less request to Hinomi without reading the answer, which is enough to rotate the MCP token or start a scan. So every `POST`, `PUT`, `PATCH` and `DELETE` under `/api` is checked:

1. `Sec-Fetch-Site` decides when it is there: `same-origin` and `none` pass, `cross-site` and `same-site` (a sibling subdomain, or the same name on another port or scheme) are refused. Browsers send it only to secure origins (HTTPS, or HTTP on `localhost`), and page script cannot change it.
2. Over plain HTTP (`http://<tailnet-ip>:3000`, a LAN name) browsers send no `Sec-Fetch-Site`, so the `Origin` check is the main path there, not a fallback. `Origin` must be one of:
   - the public address (scheme, host and port);
   - the origin the request was sent to: its `Host` with the scheme of the connection, or `X-Forwarded-Proto` and `X-Forwarded-Host` from a trusted proxy;
   - a name listed explicitly in `HINOMI_ALLOWED_HOSTS` (any scheme; an entry with a port matches that port only; `*.` patterns count, `*` and the built in names do not).

   `Origin: null` is refused.
3. A request with neither header is not from a browser (curl, scripts, a server) and passes.

The third option is for a proxy that rewrites `Host` without being trusted, such as nginx's default `proxy_set_header Host $proxy_host`: the browser's `Origin: http://hinomi.lan` then no longer matches the rebuilt `http://hinomi:3000`. A rebinding page gains nothing from it, since it controls neither the list nor the name in its own `Origin`.

A refused request gets `403` with the code `cross_site_request`, and a warning is logged at most once a minute. Reads are never refused here: without CORS headers a page on another site cannot read the answer. The webhook receivers sit outside this check, and `/mcp` has [its own](mcp.md#what-is-checked-on-each-request). The SPA's own requests are same-origin; in development the Vite proxy keeps `Host: localhost:5173`, which matches the browser's `Origin`, so nothing is needed there either.

## Behind a Docker port mapping

A common setup publishes the port only on the host's Tailscale address, for example `<tailscale-ip>:3000:3000` in compose or Coolify. What the app then sees as the client depends on how the connection enters the host. Tested on Docker Engine 29 with a dind host, a remote peer and a local client, with the userland proxy on and off:

| Connection | Container sees |
|---|---|
| A remote tailnet peer, Tailscale in its normal kernel mode | The peer's real `100.x` address (NAT keeps the source), so the state is `tailscale` |
| A process on the host itself, userland proxy on (the default) | The host address that was dialed, for example the host's own `100.x` address |
| A process on the host itself, userland proxy off | The bridge gateway, for example `172.17.0.1`: `unknown` |
| Another container through the published port | The bridge gateway or that container's address: `unknown` |

So on a host where Tailscale runs in its usual kernel mode, a browser on the tailnet is detected without any setting. Connections the host makes itself (Tailscale in userspace networking mode, `tailscale serve` on the host, or a reverse proxy on the host) can reach the container from a bridge address. Hinomi cannot tell those apart from any other container, so it reports `unknown` and keeps the warning rather than guessing.

## Behind a reverse proxy

When Traefik, Caddy, nginx or `cloudflared` sits in front, the socket peer is the proxy. Name it so its headers are believed:

```sh
# The proxy's address or its Docker network, comma separated
HINOMI_TRUSTED_PROXIES=172.20.0.0/16
```

From a trusted peer Hinomi takes the right most `X-Forwarded-For` entry that is not itself a trusted proxy (entries further left are written by the client), then `CF-Connecting-IP`, and believes `Tailscale-User-Login`. Only list addresses that nothing else can connect from: every client that can reach Hinomi from a listed address can choose its own forwarded headers.

With `tailscale serve` in front of a Docker port mapping, serve connects to the published port from the host, which the container sees as the bridge gateway. List that gateway in `HINOMI_TRUSTED_PROXIES` to get the login, and only when nothing else on the host talks to the port. Listing a peer there also turns the [Host check](#allowed-hosts-dns-rebinding) off for it, since a trusted proxy is taken to route by Host: a browser on the Docker host that reaches the published port through that gateway is then not protected against DNS rebinding. If you only want the protection and not the login, leave `HINOMI_TRUSTED_PROXIES` unset: the `*.ts.net` name serve uses passes the Host check anyway, and the cross-site check passes the page because browsers send `Sec-Fetch-Site` to that HTTPS origin.

## Cloudflare Access

Cloudflare Access adds a signed application token to every request in the `Cf-Access-Jwt-Assertion` header. To verify it, set both:

```sh
HINOMI_CF_ACCESS_TEAM_DOMAIN=<your-team-name>        # or https://<your-team-name>.cloudflareaccess.com
HINOMI_CF_ACCESS_AUD=<Application Audience (AUD) tag>  # Access controls, Applications, your app, Basic information
```

Hinomi then fetches the public keys from `https://<your-team-name>.cloudflareaccess.com/cdn-cgi/access/certs`, picks the key by the token's `kid`, checks the RS256 signature, that `iss` is the team domain, that `aud` contains the tag, and `exp` and `nbf` (with a minute of clock skew). Keys are cached for an hour and refetched when a token names a new `kid` after a rotation, at most once a minute. Setting only one of the two variables is a startup error.

Behind a `cloudflared` tunnel the socket peer is the tunnel container, a bridge address, so without verification the state stays at "header seen, not verified".
