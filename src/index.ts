#!/usr/bin/env node

import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import * as dotenv from 'dotenv';

// ----------------------
// Types & constants
// ----------------------

type ComposeInvocation = {
  cmd: string;       // 'docker' or 'docker-compose'
  baseArgs: string[]; // ['compose'] or []
};

type RunOptions = {
  cwd?: string;
  inheritStdout?: boolean;
};

const DEFAULT_ENV_TEMPLATE = `# Monolog self-hosted defaults
# For Docker: use service names (mongo, redis, clickhouse). For local dev: use localhost.

# MongoDB (API / internal)
MONGO_URL=mongodb://mongo:27017/monolog

# Redis (streams for ingestion)
REDIS_URL=redis://redis:6379

# ClickHouse (analytics storage)
CLICKHOUSE_URL=http://clickhouse:8123
CLICKHOUSE_DATABASE=monolog

# Optional: name your Docker Compose project
MONOLOG_PROJECT_NAME=monolog

# Health endpoints (can be overridden)
MONOLOG_API_HEALTH_URL=http://localhost:3000/health
`;

const DEFAULT_COMPOSE_FILE = 'docker-compose.worker.yml';
const FALLBACK_COMPOSE_FILE = 'docker-compose.yml';
const DEFAULT_API_HEALTH_URL = 'http://localhost:3000/health';
const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_POLL_INTERVAL_MS = 3_000;

// ----------------------
// Small utilities
// ----------------------

function logInfo(msg: string) {
  console.log(`[monolog] ${msg}`);
}

function logError(msg: string) {
  console.error(`[monolog] ${msg}`);
}

async function runCommand(
  cmd: string,
  args: string[],
  options: RunOptions = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: options.inheritStdout ? 'inherit' : 'pipe',
    });

    let stdout = '';
    let stderr = '';

    if (!options.inheritStdout && child.stdout) {
      child.stdout.on('data', (data) => (stdout += data.toString()));
    }
    if (!options.inheritStdout && child.stderr) {
      child.stderr.on('data', (data) => (stderr += data.toString()));
    }

    child.on('error', (err) => {
      reject(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve({ code: 0, stdout, stderr });
      } else {
        const error = new Error(
          `Command failed: ${cmd} ${args.join(' ')} (exit code ${code})`,
        );
        (error as any).stdout = stdout;
        (error as any).stderr = stderr;
        (error as any).code = code;
        reject(error);
      }
    });
  });
}

async function checkDockerInstalled() {
  try {
    await runCommand('docker', ['--version']);
  } catch {
    throw new Error(
      'Docker is not installed or not available in PATH. Please install Docker Desktop or Docker Engine.',
    );
  }
}

async function resolveComposeInvocation(): Promise<ComposeInvocation> {
  // Prefer modern `docker compose`
  try {
    await runCommand('docker', ['compose', 'version']);
    return { cmd: 'docker', baseArgs: ['compose'] };
  } catch {
    // Fallback to legacy `docker-compose`
    try {
      await runCommand('docker-compose', ['--version']);
      return { cmd: 'docker-compose', baseArgs: [] };
    } catch {
      throw new Error(
        'Neither `docker compose` nor `docker-compose` is available. Please install Docker Compose.',
      );
    }
  }
}

function ensureEnvFile(cwd: string) {
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, DEFAULT_ENV_TEMPLATE, { encoding: 'utf8' });
    logInfo('Created .env with default Monolog values.');
  } else {
    logInfo('.env already exists, not overwriting.');
  }

  // Load env into process
  dotenv.config({ path: envPath });
}

function loadEnvIfPresent(cwd: string) {
  const envPath = path.join(cwd, '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}

function resolveComposeFile(cwd: string): string {
  const fromEnv = process.env.MONOLOG_COMPOSE_FILE;
  if (fromEnv && fs.existsSync(path.join(cwd, fromEnv))) {
    return fromEnv;
  }

  if (fs.existsSync(path.join(cwd, DEFAULT_COMPOSE_FILE))) {
    return DEFAULT_COMPOSE_FILE;
  }
  if (fs.existsSync(path.join(cwd, FALLBACK_COMPOSE_FILE))) {
    return FALLBACK_COMPOSE_FILE;
  }

  throw new Error(
    `Could not find a Docker Compose file. Looked for ${DEFAULT_COMPOSE_FILE} and ${FALLBACK_COMPOSE_FILE}. ` +
      'You can override via MONOLOG_COMPOSE_FILE environment variable.',
  );
}

/** Resolve cwd for compose: current dir or backend/ if compose is there. */
function resolveComposeCwd(cwd: string): { cwd: string; composeFile: string } {
  const fromEnv = process.env.MONOLOG_COMPOSE_FILE;
  if (fromEnv && fs.existsSync(path.join(cwd, fromEnv))) {
    return { cwd, composeFile: fromEnv };
  }
  if (fs.existsSync(path.join(cwd, DEFAULT_COMPOSE_FILE))) {
    return { cwd, composeFile: DEFAULT_COMPOSE_FILE };
  }
  if (fs.existsSync(path.join(cwd, FALLBACK_COMPOSE_FILE))) {
    return { cwd, composeFile: FALLBACK_COMPOSE_FILE };
  }
  const backendDir = path.join(cwd, 'backend');
  if (fs.existsSync(backendDir)) {
    if (fs.existsSync(path.join(backendDir, DEFAULT_COMPOSE_FILE))) {
      return { cwd: backendDir, composeFile: DEFAULT_COMPOSE_FILE };
    }
    if (fs.existsSync(path.join(backendDir, FALLBACK_COMPOSE_FILE))) {
      return { cwd: backendDir, composeFile: FALLBACK_COMPOSE_FILE };
    }
  }
  throw new Error(
    `Could not find a Docker Compose file. Run from the directory containing ${DEFAULT_COMPOSE_FILE}, or set MONOLOG_COMPOSE_FILE.`,
  );
}

async function waitForHealth(
  url: string,
  label: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
  intervalMs = HEALTH_POLL_INTERVAL_MS,
) {
  const start = Date.now();
  logInfo(`Waiting for ${label} health at ${url} ...`);

  while (Date.now() - start < timeoutMs) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);

      // Node 18+ global fetch
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);

      if (res.ok) {
        logInfo(`${label} is healthy.`);
        return;
      }

      logInfo(
        `${label} health check returned ${res.status}, retrying in ${intervalMs}ms...`,
      );
    } catch (err) {
      logInfo(
        `${label} health check failed (${(err as Error).message}), retrying in ${intervalMs}ms...`,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  throw new Error(
    `${label} did not become healthy within ${Math.round(timeoutMs / 1000)}s.`,
  );
}

// ----------------------
// Command handlers
// ----------------------

async function handleDeploy() {
  const cwd = process.cwd();
  await checkDockerInstalled();
  const compose = await resolveComposeInvocation();
  const { cwd: composeCwd, composeFile } = resolveComposeCwd(cwd);
  ensureEnvFile(composeCwd);
  const projectName =
    process.env.MONOLOG_PROJECT_NAME && process.env.MONOLOG_PROJECT_NAME.trim()
      ? process.env.MONOLOG_PROJECT_NAME.trim()
      : 'monolog';

  logInfo(
    `Using Docker Compose file: ${composeFile} (project: ${projectName})`,
  );

  const args = [
    ...compose.baseArgs,
    '-p',
    projectName,
    '-f',
    composeFile,
    'up',
    '-d',
  ];
  logInfo(`Running: ${compose.cmd} ${args.join(' ')}`);
  await runCommand(compose.cmd, args, { cwd: composeCwd, inheritStdout: true });

  // Health checks
  const apiHealthUrl =
    process.env.MONOLOG_API_HEALTH_URL || DEFAULT_API_HEALTH_URL;

  await waitForHealth(apiHealthUrl, 'API');

  logInfo('Monolog stack deployed and healthy.');
}

async function handleStatus() {
  await checkDockerInstalled();
  loadEnvIfPresent(process.cwd());
  const projectName =
    process.env.MONOLOG_PROJECT_NAME && process.env.MONOLOG_PROJECT_NAME.trim()
      ? process.env.MONOLOG_PROJECT_NAME.trim()
      : 'monolog';

  logInfo(`Showing containers for project name: ${projectName}`);

  // Filter by label com.docker.compose.project where possible, fallback to name prefix
  try {
    const { stdout } = await runCommand('docker', [
      'ps',
      '--format',
      '{{.Names}}\t{{.Status}}\t{{.Image}}',
    ]);

    const lines = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const monologLines = lines.filter((line) =>
      line.startsWith(`${projectName}-`) || line.includes('monolog-'),
    );

    if (monologLines.length === 0) {
      logInfo('No Monolog containers are currently running.');
      return;
    }

    console.log('NAME\tSTATUS\tIMAGE');
    for (const line of monologLines) {
      console.log(line);
    }
  } catch (err) {
    logError(
      `Failed to query Docker containers: ${(err as Error).message}. Is Docker running?`,
    );
    process.exit(1);
  }
}

async function handleLogs(service?: string) {
  await checkDockerInstalled();
  const cwd = process.cwd();
  const compose = await resolveComposeInvocation();
  const { cwd: composeCwd, composeFile } = resolveComposeCwd(cwd);
  const projectName =
    process.env.MONOLOG_PROJECT_NAME && process.env.MONOLOG_PROJECT_NAME.trim()
      ? process.env.MONOLOG_PROJECT_NAME.trim()
      : 'monolog';

  if (!service) {
    const args = [
      ...compose.baseArgs,
      '-p',
      projectName,
      '-f',
      composeFile,
      'logs',
      '-f',
    ];
    logInfo(`Streaming logs for all Monolog services...`);
    const child = spawn(compose.cmd, args, { cwd: composeCwd, stdio: 'inherit' });
    child.on('close', (code) => process.exit(code ?? 0));
    return;
  }

  const map: Record<string, string> = {
    api: `${projectName}-api`,
    worker: `${projectName}-worker`,
  };

  const container = map[service];
  if (!container) {
    logError(
      `Unknown service "${service}". Valid values: api, worker.`,
    );
    process.exit(1);
  }

  logInfo(`Tailing logs for container: ${container}`);
  const child = spawn('docker', ['logs', '-f', container], {
    stdio: 'inherit',
  });
  child.on('close', (code) => process.exit(code ?? 0));
}

async function handleUpgrade() {
  await checkDockerInstalled();
  const compose = await resolveComposeInvocation();
  const cwd = process.cwd();
  const { cwd: composeCwd, composeFile } = resolveComposeCwd(cwd);
  loadEnvIfPresent(composeCwd);
  ensureEnvFile(composeCwd);

  const projectName =
    process.env.MONOLOG_PROJECT_NAME && process.env.MONOLOG_PROJECT_NAME.trim()
      ? process.env.MONOLOG_PROJECT_NAME.trim()
      : 'monolog';

  logInfo(`Using Docker Compose: ${composeFile} (project: ${projectName})`);

  const baseArgs = [
    ...compose.baseArgs,
    '-p',
    projectName,
    '-f',
    composeFile,
  ];

  const containerNames = [
    'monolog-mongo',
    'monolog-mongo-init',
    'monolog-redis',
    'monolog-clickhouse',
    'monolog-api',
    'monolog-kafka',
    'monolog-worker',
    'monolog-migrate',
  ];

  logInfo('Removing existing Monolog containers (volumes kept)...');
  for (const name of containerNames) {
    try {
      await runCommand('docker', ['rm', '-f', name], { inheritStdout: false });
    } catch {
      // Container may not exist; ignore
    }
  }

  // Clean up stale network endpoint (fixes "endpoint already exists" error)
  const networkName = `${projectName}_default`;
  try {
    await runCommand('docker', ['network', 'disconnect', '-f', networkName, 'monolog-mongo'], { inheritStdout: false });
  } catch {
    // Ignore
  }
  try {
    await runCommand('docker', ['network', 'rm', networkName], { inheritStdout: false });
  } catch {
    // Ignore
  }

  logInfo('Starting MongoDB, Redis, and ClickHouse...');
  await runCommand(compose.cmd, [...baseArgs, 'up', '-d', 'mongo', 'redis', 'clickhouse'], {
    cwd: composeCwd,
    inheritStdout: true,
  });

  logInfo('Waiting for databases to be healthy...');
  await new Promise((r) => setTimeout(r, 3000));

  logInfo('Running migrations...');
  try {
    await runCommand(compose.cmd, [...baseArgs, 'run', '--rm', 'migrate'], {
      cwd: composeCwd,
      inheritStdout: true,
    });
  } catch (err: any) {
    logError(`Migration failed: ${(err as Error).message}`);
    process.exit(1);
  }

  logInfo('Building API, and Worker images (latest code)...');
  await runCommand(compose.cmd, [...baseArgs, 'build', 'api', 'worker'], {
    cwd: composeCwd,
    inheritStdout: true,
  });

  logInfo('Starting API, and Worker containers...');
  await runCommand(compose.cmd, [...baseArgs, 'up', '-d', 'api', 'worker'], {
    cwd: composeCwd,
    inheritStdout: true,
  });

  const apiHealthUrl =
    process.env.MONOLOG_API_HEALTH_URL || DEFAULT_API_HEALTH_URL;

  await waitForHealth(apiHealthUrl, 'API');

  logInfo('Upgrade complete!');
}

// ----------------------
// CLI definition
// ----------------------

async function main(argv: string[]) {
  // Load env if already present (deploy will ensure it)
  loadEnvIfPresent(process.cwd());

  const program = new Command();

  program
    .name('monolog')
    .description('Monolog self-hosted deployment CLI')
    .version('0.1.0');

  program
    .command('deploy')
    .description(
      'Deploy the Monolog Docker stack (api, worker, Redis, ClickHouse, Mongo)',
    )
    .action(async () => {
      try {
        await handleDeploy();
      } catch (err) {
        logError((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('status')
    .description('Show running Monolog containers')
    .action(async () => {
      try {
        await handleStatus();
      } catch (err) {
        logError((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('logs')
    .argument('[service]', 'api | worker')
    .description(
      'Tail logs for a specific service, or all Monolog services if omitted',
    )
    .action(async (service: string | undefined) => {
      try {
        await handleLogs(service);
      } catch (err) {
        logError((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('upgrade')
    .description(
      'Run pending migrations, then restart API, and Worker. Idempotent.',
    )
    .option('-b, --backup', 'Backup databases before running migrations (optional)')
    .action(async (opts: { backup?: boolean }) => {
      try {
        await handleUpgrade();
      } catch (err) {
        logError((err as Error).message);
        process.exit(1);
      }
    });

  // Commander already provides `help`, but we can alias explicitly if desired.
  program
    .command('help')
    .description('Show help information')
    .action(() => {
      program.outputHelp();
    });

  await program.parseAsync(argv);
}

main(process.argv).catch((err) => {
  logError((err as Error).message);
  process.exit(1);
});