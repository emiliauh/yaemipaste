# Nginx deployment

## Same host

```nginx
server {
  listen 443 ssl http2;
  server_name paste.example.com;
  client_max_body_size 0;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 1d;
    proxy_send_timeout 1d;
    send_timeout 1d;
    client_body_timeout 1d;
  }
}
```

Uploads have no size limit by default, so an outer proxy must not add one.
With buffering on, Nginx spools every upload and download to its own temp
directory first. The timeouts above limit idle gaps, not transfer length. The
bundled UI proxy applies the same settings to `/api/` and the raw file routes.

The bundled UI proxy handles the NestJS API, auth, public-link resolution,
and public raw paths. Browser routes such as `/files`, `/history`, `/login`,
`/register`, and `/admin` receive the SPA shell.

Run `nginx -t` before a reload.

## Split host

Expose the NestJS API through a separate TLS server at `api.example.com` and
proxy it to `127.0.0.1:8000`, with the same `client_max_body_size`, buffering,
and timeout settings. The UI server must send raw public-file requests
to that API host. Apply SPA fallback only after API, auth, and raw route
matching. Use the exact CORS and CSP values from
`docs/deployment/production.md`.

Do not cache `index.html`, API or auth responses, metadata, or 404 responses.
Cache only fingerprinted files under `/assets/`.
