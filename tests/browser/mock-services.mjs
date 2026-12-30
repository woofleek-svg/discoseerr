import http from 'node:http';

const plexTvPort = Number(process.env.BROWSER_PLEX_TV_PORT ?? 4101);
const plexPort = Number(process.env.BROWSER_PLEX_PORT ?? 4102);
const lidarrPort = Number(process.env.BROWSER_LIDARR_PORT ?? 4103);

function sendJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

function createMockServer(handler) {
  return http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      sendJson(response, 200, { ok: true });
      return;
    }
    handler(request, response, url);
  });
}

const plexTv = createMockServer((request, response, url) => {
  if (request.method === 'POST' && url.pathname === '/api/v2/pins') {
    sendJson(response, 200, { id: 4242, code: 'browser-smoke-code' });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/v2/pins/4242') {
    sendJson(response, 200, {
      id: 4242,
      authToken: 'browser-smoke-plex-token',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/users/account.json') {
    sendJson(response, 200, {
      user: {
        id: 101,
        username: 'Browser Smoke Admin',
        email: 'browser-smoke@example.invalid',
        thumb: null,
      },
    });
    return;
  }
  sendJson(response, 404, { error: 'Not found' });
});

const plex = createMockServer((_request, response, url) => {
  if (url.pathname === '/identity') {
    sendJson(response, 200, {
      MediaContainer: {
        machineIdentifier: 'browser-smoke-machine',
        version: '1.0.0',
      },
    });
    return;
  }
  sendJson(response, 404, { error: 'Not found' });
});

const lidarr = createMockServer((_request, response, url) => {
  const payloads = {
    '/api/v1/system/status': { version: '1.0.0', appName: 'Lidarr' },
    '/api/v1/qualityprofile': [{ id: 1, name: 'HD-1080p' }],
    '/api/v1/metadataprofile': [{ id: 1, name: 'Album' }],
    '/api/v1/rootfolder': [{ id: 1, path: '/music' }],
  };
  const payload = payloads[url.pathname];
  if (payload) {
    sendJson(response, 200, payload);
    return;
  }
  sendJson(response, 404, { error: 'Not found' });
});

const servers = [
  [plexTv, plexTvPort],
  [plex, plexPort],
  [lidarr, lidarrPort],
];

for (const [server, port] of servers) {
  server.listen(port, '127.0.0.1');
}

function shutdown() {
  for (const [server] of servers) server.close();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
