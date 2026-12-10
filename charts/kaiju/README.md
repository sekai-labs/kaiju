# Kaiju Helm Chart

Deploy [Kaiju](https://codeberg.org/sekai-labs/kaiju) — a distributed k6 load testing platform with plans-as-data, OpenAPI import, multi-agent orchestration, and Excel/JSON/CSV reporting — on Kubernetes.

## Prerequisites

- Kubernetes 1.24+
- Helm 3.12+
- A default `StorageClass` (or set `api.persistence.storageClass` / `postgresql.persistence.storageClass`) if persistence is enabled

## Installation

Install directly from the GHCR OCI registry:

```bash
helm install kaiju oci://ghcr.io/sekai-labs/charts/kaiju \
  --namespace kaiju --create-namespace
```

Or install with custom secrets and Ingress:

```bash
helm install kaiju oci://ghcr.io/sekai-labs/charts/kaiju \
  --namespace kaiju --create-namespace \
  --set api.env.publicUrl=https://kaiju.example.com \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host=kaiju.example.com
```

## Secrets Guidance

By default, if `secrets.existingSecret` and individual secret values are left empty, the chart generates cryptographically random fallback secrets on initial install and preserves them across `helm upgrade` via `lookup`.

For production deployments, either:
1. Pre-create a Kubernetes `Secret` and pass `--set secrets.existingSecret=my-kaiju-secret` containing:
   - `KAIJU_JWT_SECRET` (32+ characters)
   - `KAIJU_SECRET` (32+ characters)
   - `KAIJU_SEED_PASSWORD`
   - `KAIJU_SEED_AGENT_TOKEN`
   - `POSTGRES_PASSWORD` (required when `postgresql.enabled=true`)
2. Or pass strong values via `--set secrets.jwtSecret=...` (or a sealed/external secrets manager).

## Configuration

| Parameter | Description | Default |
|---|---|---|
| `api.replicaCount` | Number of API server replicas | `1` |
| `api.image.repository` | API container image | `ghcr.io/sekai-labs/kaiju-api` |
| `api.image.tag` | API image tag (defaults to `Chart.AppVersion`) | `""` |
| `api.service.port` | API service port | `4000` |
| `api.persistence.enabled` | Persist `/data` (exports, data sheets) | `true` |
| `api.persistence.size` | PVC size for `/data` | `5Gi` |
| `api.env.publicUrl` | Browser-facing public URL | `http://localhost:8080` |
| `api.env.corsOrigin` | Comma-separated CORS allowlist (`*` rejected in prod) | `""` (uses `publicUrl`) |
| `api.env.trustedProxies` | Comma-separated trusted proxy IPs/CIDRs | `""` |
| `api.env.trustedProxyHops` | Trusted proxy hop count when `trustedProxies` is empty | `"1"` |
| `api.env.rateLimitFailClosed` | Return 503 if Redis is configured and unreachable | `"1"` |
| `api.env.webhookAllowLegacySecret` | Allow unsigned `X-Kaiju-Secret` webhooks | `"0"` |
| `api.env.allowPrivateImport` | Allow private-network OpenAPI imports | `"0"` |
| `api.env.allowRegistration` | Allow self-service signup on `/login` | `"0"` |
| `web.replicaCount` | Number of Web BFF replicas | `1` |
| `web.image.repository` | Web container image | `ghcr.io/sekai-labs/kaiju-web` |
| `web.service.port` | Web service port | `8080` |
| `agent.enabled` | Deploy built-in k6 load agent | `true` |
| `agent.replicaCount` | Number of agent replicas | `1` |
| `agent.maxVus` | Max VUs advertised per agent | `500` |
| `postgresql.enabled` | Deploy bundled TimescaleDB StatefulSet | `true` |
| `postgresql.persistence.size` | TimescaleDB PVC size | `10Gi` |
| `postgresql.externalUrl` | External Postgres URL when `postgresql.enabled=false` | `""` |
| `redis.enabled` | Deploy bundled Redis for distributed rate limiting | `false` |
| `redis.externalUrl` | External Redis URL when `redis.enabled=false` | `""` |
| `secrets.existingSecret` | Name of pre-created Secret | `""` |
| `ingress.enabled` | Enable Ingress resource for Web BFF | `false` |
| `serviceAccount.create` | Create ServiceAccount | `true` |

## Artifact Hub Registration

1. Push a release tag (`git tag v0.3.1 && git push origin v0.3.1`) to trigger `.github/workflows/helm-release.yml`, which packages and pushes the chart to `oci://ghcr.io/sekai-labs/charts/kaiju`.
2. On [Artifact Hub](https://artifacthub.io/), add a new repository of kind **Helm charts** with URL `oci://ghcr.io/sekai-labs/charts/kaiju`.
3. To claim **Verified Publisher** status, publish `artifacthub-repo.yml` with your Artifact Hub `repositoryID` in the OCI/repository metadata.
