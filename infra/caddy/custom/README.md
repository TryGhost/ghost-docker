# Custom Caddy sites

Files matching `*.caddy` in this directory are imported into the shared
Caddy. Use them for sites on this server that are not Ghost sites behind it,
for example:

```caddyfile
status.example.com {
	reverse_proxy 172.17.0.1:9000
}
```

A name with a block here is served by that block, never passed on to a Ghost
site. A Ghost site's own routes are in its own directory, in
`caddy/sites/site.caddy`.

Reload Caddy after a change; it refuses a configuration that does not load and
keeps serving the previous one:

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```
