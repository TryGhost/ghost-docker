# Caddy global options

Files matching `*.caddy` in this directory are imported into the shared
Caddy's global options block. They apply to every site behind it, for example:

```caddyfile
# The ACME account, which receives Let's Encrypt's expiry notices.
email you@example.com
```

Reload Caddy after a change:

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```
