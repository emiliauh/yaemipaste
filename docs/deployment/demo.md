# Demo environment deployment (`demo-paste.yaemi.one`)

The demo site is built directly from `main` with `VITE_DEMO_MODE=1` and runs as a
single read-only static Nginx container (`yaemipaste-demo-ui`). It has no
backend process, no SQLite database, no upload volumes, and no network proxy to
production APIs. All data lives strictly inside each visitor's browser memory
and resets on reload or when clicking **Reset**.

## What is isolated
- Built with `docker/nginx/demo.conf`: `/api/` and `/auth/` return `404` JSON.
- Strict CSP allows only `'self'`, `blob:`, and `data:` connections/media.
- The demo runtime fetch interceptor blocks any cross-origin request with `403`.
- Production builds (`VITE_DEMO_MODE=0`, default) tree-shake `src/lib/demo/*`
  completely out of `dist/`.

## Run locally or on the host

```bash
docker compose -f docker-compose.demo.yml up -d --build
```

By default it listens on `127.0.0.1:48700` with `mem_limit: 128m` and a
read-only root filesystem.

## Keep automatically up to date with `main`

Every push to `main` touching frontend or demo config files triggers
`.github/workflows/publish-demo-image.yml`, publishing:

```text
ghcr.io/emiliauh/yaemipaste-demo:main
ghcr.io/emiliauh/yaemipaste-demo:sha-<commit>
```

To auto-pull updates on the host, either run a periodic pull command via cron
or systemd timer:

```bash
cd /opt/yaemipaste && docker compose -f docker-compose.demo.yml pull && docker compose -f docker-compose.demo.yml up -d
```

## Reverse proxy & DNS setup for `demo-paste.yaemi.one`

### Cloudflare Tunnel (recommended on this host)

1. In the Cloudflare dashboard for the `yaemi.one` tunnel (or in
   `/etc/cloudflared/config.yml` if managing ingress locally), add a single
   ingress rule pointing to the local demo container:

   ```yaml
   - hostname: demo-paste.yaemi.one
     service: http://127.0.0.1:48700
   ```

2. Add the DNS record (Cloudflare automatically creates this if added via the
   Zero Trust dashboard):

   - **Type:** `CNAME`
   - **Name:** `demo-paste`
   - **Target:** `<your-tunnel-id>.cfargotunnel.com`
   - **Proxy status:** Proxied

### Optional Caddy origin block

If routing through Caddy instead of directly from `cloudflared`:

```caddy
demo-paste.yaemi.one {
  tls internal
  reverse_proxy 127.0.0.1:48700
}
```
