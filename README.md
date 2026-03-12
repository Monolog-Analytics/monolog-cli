# monolog-cli

CLI to deploy and manage a self-hosted [Monolog](https://monolog.io) stack: API, ingestion worker, Redis, ClickHouse, and MongoDB.

## Requirements

- **Node.js** ≥ 18
- **Docker** (Docker Desktop or Docker Engine)
- **Docker Compose** (`docker compose` or `docker-compose` in PATH)

## Installation

```bash
npm install -g monolog-cli
```

Or run via npx without installing:

```bash
npx monolog-cli <command>
```

## Commands

| Command | Description |
|--------|-------------|
| `monolog deploy` | Deploy the full Docker stack and wait for API health |
| `monolog status` | List running Monolog containers |
| `monolog logs [service]` | Tail logs for `api`, `worker`, or all services |
| `monolog upgrade` | Run migrations, rebuild API/worker, and restart (idempotent) |
| `monolog help` | Show help |

### deploy

Runs from the directory that contains your Docker Compose file (or from repo root; the CLI also checks `backend/`).

1. Ensures Docker is available
2. Creates a `.env` from a default template if missing (does not overwrite existing `.env`)
3. Runs `docker compose up -d` (or `docker-compose up -d`)
4. Polls the API health endpoint until it responds successfully (default: `http://localhost:3000/health`)

```bash
monolog deploy
```

### status

Lists running containers for the current Monolog project (by name prefix or Compose project name).

```bash
monolog status
```

### logs

Stream logs for all services or a single service (`api` or `worker`).

```bash
monolog logs           # all services
monolog logs api       # API only
monolog logs worker    # Worker only
```

### upgrade

Use after pulling new code or when you need to run migrations and restart the app stack.

1. Stops and removes Monolog containers (volumes are kept)
2. Cleans up the Compose network if needed
3. Starts MongoDB, Redis, and ClickHouse
4. Runs the `migrate` service (Mongo + ClickHouse migrations)
5. Rebuilds and starts the API and Worker
6. Waits for the API health check

```bash
monolog upgrade
```

Also used by the backend migrations docs:

```bash
npx monolog-cli upgrade
```

## Configuration

### Environment variables

The CLI uses a `.env` file in the same directory as the Compose file (current directory or `backend/`). You can override behavior with:

| Variable | Description |
|----------|-------------|
| `MONOLOG_PROJECT_NAME` | Docker Compose project name (default: `monolog`) |
| `MONOLOG_COMPOSE_FILE` | Compose file name (default: `docker-compose.worker.yml`, fallback `docker-compose.yml`) |
| `MONOLOG_API_HEALTH_URL` | API health URL for deploy/upgrade (default: `http://localhost:3000/health`) |

Default `.env` template (for Docker Compose service names):

```env
MONGO_URL=mongodb://mongo:27017/monolog
REDIS_URL=redis://redis:6379
CLICKHOUSE_URL=http://clickhouse:8123
CLICKHOUSE_DATABASE=monolog
MONOLOG_PROJECT_NAME=monolog
MONOLOG_API_HEALTH_URL=http://localhost:3000/health
```

For local dev (no Docker for API), use `localhost` instead of service names for `MONGO_URL`, `REDIS_URL`, and `CLICKHOUSE_URL`.

### Compose file location

The CLI looks for a Compose file in this order:

1. `MONOLOG_COMPOSE_FILE` (if set and the file exists)
2. `docker-compose.worker.yml` in the current directory
3. `docker-compose.yml` in the current directory
4. `backend/docker-compose.worker.yml`
5. `backend/docker-compose.yml`

Run `monolog deploy` or `monolog upgrade` from the repo root or from the directory that contains the chosen Compose file.

## Development

```bash
cd monolog-cli
npm install
npm run build    # compile TypeScript to dist/
npm start        # run with ts-node (src/index.ts)
```

Binary after build:

```bash
node dist/index.js deploy
# or link globally: npm link && monolog deploy
```

## License

Use and modification are allowed; resale is not. See [LICENSE](LICENSE) for full terms.
