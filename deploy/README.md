# Self-hosting Warden

The full Warden stack — dashboard + metrics — runs from one compose file using only open-source images. See also [docs/deployment.md](../docs/deployment.md).

## Quick start

```bash
# 1. Build the static dashboard (reads the seeded snapshot; regenerate with `pnpm --filter dashboard snapshot`)
pnpm --filter dashboard build

# 2. Bring up the stack
GRAFANA_PASSWORD=<choose one> docker compose -f deploy/docker-compose.yml up -d
```

| Service | URL | Purpose |
|---------|-----|---------|
| Dashboard | http://localhost:3001 | Coverage matrix, trends, gate, E2E replay, learning |
| GitHub App | http://localhost:3002 | Cross-repo coverage sync webhook server (opt-in) |
| Grafana | http://localhost:3000 | Pre-provisioned QA dashboards (login `admin` / `$GRAFANA_PASSWORD`) |
| Prometheus | http://localhost:9090 | Metrics store |
| Pushgateway | http://localhost:9091 | Where each CI run pushes metrics |

## Cross-repo coverage sync (GitHub App)

The `github-app` service runs the [coverage-sync](../docs/coverage-sync.md) webhook server. It's opt-in — configure it only if you want cross-repo test/doc suggestions:

```bash
cp deploy/.env.example deploy/.env   # then fill in the GitHub App values
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build github-app
```

Register a GitHub App first (Contents R/W, Pull requests W, Checks W; subscribe to *Pull request*; webhook URL `https://<host>:3002/api/github/webhooks`) and put its App ID, private key, webhook secret, and an `ANTHROPIC_API_KEY` in `deploy/.env`. `deploy/.env` is gitignored — never commit it.

`GRAFANA_PASSWORD` is required; there is no default. Put it in `deploy/.env` to set it once.

## Wiring CI to the stack

Point Warden's config at your pushgateway so every run publishes metrics:

```ts
// warden.config.ts — literal values only: Warden parses this file as data, never executes it.
export default {
  reporting: {
    prometheus: { enabled: true, pushgatewayUrl: 'http://pushgateway:9091' },
  },
};
```

## Notes

- The dashboard is a static export served by nginx. Rebuild (`pnpm --filter dashboard build`) to refresh it; in production, wire the snapshot step to your real execution store.
- Prometheus and Grafana configs live in [`packages/observability/monitoring/`](../packages/observability/monitoring/) and are mounted read-only.
- Only the webhook server listens on the network. The rest listens on `127.0.0.1`, because none of it but Grafana has a login: put a reverse proxy that asks for one in front before exposing it.
