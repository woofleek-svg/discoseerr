import { execFile } from 'node:child_process';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const PLEX_TOKEN = 'plex-test-token';
const LIDARR_API_KEY = 'lidarr-test-key';
const SCRIPT = path.resolve(import.meta.dirname, '../scripts/verify-live-integrations.ts');
const ROOT = path.resolve(import.meta.dirname, '..');

interface RunningServer {
  server: Server;
  url: string;
}

let plex: RunningServer;
let lidarr: RunningServer;
let app: RunningServer;
let statusFails = false;

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
): Promise<RunningServer> {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch((error: unknown) => {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock server did not bind');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function stopServer(running: RunningServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    running.server.close((error) => (error ? reject(error) : resolve()));
  });
}

beforeAll(async () => {
  plex = await startServer((request, response) => {
    if (request.url !== '/identity') {
      sendJson(response, 404, { error: 'not found' });
      return;
    }
    if (request.headers['x-plex-token'] !== PLEX_TOKEN) {
      sendJson(response, 401, { error: 'invalid Plex token' });
      return;
    }
    sendJson(response, 200, {
      MediaContainer: { machineIdentifier: 'mock-machine', version: '1.2.3' },
    });
  });

  lidarr = await startServer((request, response) => {
    if (request.url !== '/api/v1/system/status') {
      sendJson(response, 404, { error: 'not found' });
      return;
    }
    if (request.headers['x-api-key'] !== LIDARR_API_KEY) {
      sendJson(response, 401, { error: 'invalid Lidarr key' });
      return;
    }
    sendJson(response, 200, { appName: 'Lidarr', version: '1.2.3' });
  });

  app = await startServer(async (request, response) => {
    const url = request.url ?? '';
    if (url === '/api/status' && request.method === 'GET') {
      if (statusFails) {
        sendJson(response, 500, {
          error: `status failure ${PLEX_TOKEN} ${LIDARR_API_KEY}`,
        });
        return;
      }
      sendJson(response, 200, {
        app: 'discoseerr',
        integrations: { plex: 'reachable', lidarr: 'reachable' },
      });
      return;
    }
    if (url === '/api/auth/plex' && request.method === 'POST') {
      const body = JSON.parse(await readBody(request)) as { authToken?: string };
      if (body.authToken !== PLEX_TOKEN) {
        sendJson(response, 401, { error: 'invalid auth token' });
        return;
      }
      sendJson(
        response,
        200,
        { user: { id: 1, role: 'ADMIN' } },
        { 'Set-Cookie': 'discoseerr-test=session; HttpOnly; Path=/' }
      );
      return;
    }
    if (url === '/api/settings' && request.method === 'GET') {
      if (!request.headers.cookie?.includes('discoseerr-test=session')) {
        sendJson(response, 401, { error: 'authentication required' });
        return;
      }
      sendJson(response, 200, {
        settings: {
          plexUrl: plex.url,
          plexToken: 'masked',
          lidarrUrl: lidarr.url,
          lidarrApiKey: 'masked',
          lidarrQualityProfileId: 1,
          lidarrMetadataProfileId: 2,
          lidarrRootFolderPath: '/music',
        },
      });
      return;
    }
    if (url === '/api/settings/test-plex' && request.method === 'POST') {
      const body = JSON.parse(await readBody(request)) as { plexToken?: string };
      if (body.plexToken !== PLEX_TOKEN) {
        sendJson(response, 401, { error: 'invalid Plex token' });
        return;
      }
      sendJson(response, 200, { ok: true, machineIdentifier: 'mock-machine', version: '1.2.3' });
      return;
    }
    if (url === '/api/settings/test-lidarr' && request.method === 'POST') {
      const body = JSON.parse(await readBody(request)) as { lidarrApiKey?: string };
      if (body.lidarrApiKey !== LIDARR_API_KEY) {
        sendJson(response, 401, { error: 'invalid Lidarr key' });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        version: '1.2.3',
        qualityProfiles: [{ id: 1, name: 'HD' }],
        metadataProfiles: [{ id: 2, name: 'Albums' }],
        rootFolders: [{ id: 3, path: '/music' }],
      });
      return;
    }
    sendJson(response, 404, { error: 'not found' });
  });
});

afterAll(async () => {
  await Promise.all([stopServer(plex), stopServer(lidarr), stopServer(app)]);
});

interface SmokeRun {
  code: number;
  stdout: string;
  stderr: string;
}

function runSmoke(overrides: Record<string, string> = {}): Promise<SmokeRun> {
  const env = {
    ...process.env,
    PLEX_URL: plex.url,
    PLEX_TOKEN,
    LIDARR_URL: lidarr.url,
    LIDARR_API_KEY,
    APP_URL: app.url,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    ...overrides,
  };
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--experimental-strip-types', SCRIPT],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 20000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
      }
    );
  });
}

describe('live integration smoke', () => {
  test('checks Plex, Lidarr, status, and setup fields without logging secrets', async () => {
    const result = await runSmoke();
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).toBe(0);
    expect(output).toContain('PASS Plex identity');
    expect(output).toContain('PASS Lidarr authentication');
    expect(output).toContain('PASS Discoseerr /api/status');
    expect(output).toContain('PASS Setup field loading');
    expect(output).toContain('1 quality, 1 metadata profiles, 1 root folders loaded');
    expect(output).not.toContain(PLEX_TOKEN);
    expect(output).not.toContain(LIDARR_API_KEY);
  });

  test('skips clearly when required configuration is incomplete', async () => {
    const result = await runSmoke({
      PLEX_TOKEN: ' ',
      LIDARR_API_KEY: ' ',
      APP_URL: ' ',
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).toBe(0);
    expect(output).toContain('SKIP live integration smoke: missing');
    expect(output).toContain('PLEX_TOKEN');
    expect(output).toContain('LIDARR_API_KEY');
    expect(output).toContain('APP_URL');
  });

  test('fails the affected check and redacts credentials from errors', async () => {
    statusFails = true;
    try {
      const result = await runSmoke();
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.code).toBe(1);
      expect(output).toContain('FAIL Discoseerr /api/status');
      expect(output).toContain('[REDACTED]');
      expect(output).toContain('PASS Plex identity');
      expect(output).toContain('PASS Setup field loading');
      expect(output).not.toContain(PLEX_TOKEN);
      expect(output).not.toContain(LIDARR_API_KEY);
    } finally {
      statusFails = false;
    }
  });
});
