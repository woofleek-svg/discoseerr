import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';
import { XMLParser } from 'fast-xml-parser';

const REQUIRED_ENV = [
  'PLEX_URL',
  'PLEX_TOKEN',
  'LIDARR_URL',
  'LIDARR_API_KEY',
  'APP_URL',
] as const;

type SmokeEnv = Record<string, string | undefined>;
type JsonObject = Record<string, unknown>;

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

function usable(value: string | undefined): boolean {
  return Boolean(value?.trim() && !/^<.*>$/.test(value.trim()));
}

function normalizeUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

async function loadEnvIfPresent(): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(path.resolve(process.cwd(), '.env'), 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const separator = trimmed.indexOf('=');
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^"|"$/g, '');
    if (key && !process.env[key]) process.env[key] = value;
  }
}

function redactSecrets(text: string, env: SmokeEnv): string {
  let redacted = text;
  const secrets = [env.PLEX_TOKEN, env.LIDARR_API_KEY]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));

  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    redacted = redacted.replaceAll(secret, '[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 6) {
      redacted = redacted.replaceAll(encoded, '[REDACTED]');
    }
  }

  return redacted
    .replace(/([?&](?:apikey|api_key|x-plex-token|token|authtoken)=)[^&\s"'#]+/gi, '$1[REDACTED]')
    .replace(/(x-api-key|x-plex-token\s*[:=]\s*)[^\s"',;}\]]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/@\s]+@/g, '$1[REDACTED]@');
}

function errorDetail(error: unknown, env: SmokeEnv): string {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const data = error.response?.data as JsonObject | string | undefined;
    let message = error.message;
    if (typeof data === 'string' && data.trim()) {
      message = data.trim().slice(0, 300);
    } else if (data && typeof data === 'object') {
      const candidate = data.error ?? data.message ?? data.errorMessage;
      if (Array.isArray(candidate)) {
        message = candidate.map(String).join('; ');
      } else if (typeof candidate === 'string') {
        message = candidate;
      }
    }
    return redactSecrets(`HTTP ${status ?? 'request failed'}: ${message}`, env);
  }
  return redactSecrets(error instanceof Error ? error.message : String(error), env);
}

function asObject(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object response');
  }
  return value as JsonObject;
}

function requiredString(object: JsonObject, key: string): string {
  const value = object[key];
  if (typeof value !== 'string' || !value) {
    throw new Error(`Response did not include ${key}`);
  }
  return value;
}

async function request(config: AxiosRequestConfig): Promise<AxiosResponse> {
  const response = await axios.request({
    ...config,
    timeout: 15000,
    validateStatus: () => true,
  });
  if (response.status < 200 || response.status >= 300) {
    const data = response.data as JsonObject | string | undefined;
    let detail = '';
    if (typeof data === 'string') {
      detail = data.trim().slice(0, 300);
    } else if (data && typeof data === 'object') {
      const candidate = data.error ?? data.message ?? data.errorMessage;
      if (typeof candidate === 'string') detail = candidate;
      if (Array.isArray(candidate)) detail = candidate.map(String).join('; ');
    }
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  return response;
}

function sessionCookie(response: AxiosResponse): string {
  const header = response.headers['set-cookie'];
  const values = Array.isArray(header) ? header : header ? [header] : [];
  const cookies = values
    .map((value) => value.split(';', 1)[0])
    .filter((value) => value.includes('='));
  if (!cookies.length) throw new Error('Plex login did not return a session cookie');
  return cookies.join('; ');
}

async function checkPlexIdentity(env: SmokeEnv): Promise<string> {
  const response = await request({
    method: 'GET',
    url: `${normalizeUrl(env.PLEX_URL!)}/identity`,
    headers: {
      Accept: 'application/json, application/xml, text/xml',
      'X-Plex-Token': env.PLEX_TOKEN,
    },
    responseType: 'text',
  });
  const raw = response.data;
  let parsed: unknown;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    parsed = JSON.parse(raw);
  } else if (typeof raw === 'string') {
    const parser = new XMLParser({
      ignoreAttributes: false,
      processEntities: {
        maxTotalExpansions: 32,
        maxEntityCount: 1,
        maxEntitySize: 64,
      },
    });
    parsed = parser.parse(raw);
  } else {
    parsed = raw;
  }
  const root = asObject(parsed);
  const container = asObject(root.MediaContainer ?? root);
  const machineIdentifier = requiredString(container, 'machineIdentifier');
  const version = container.version ? String(container.version) : 'unknown';
  return `machine ${machineIdentifier}, version ${version}`;
}

async function checkLidarrAuthentication(env: SmokeEnv): Promise<string> {
  const response = await request({
    method: 'GET',
    url: `${normalizeUrl(env.LIDARR_URL!)}/api/v1/system/status`,
    headers: { 'X-Api-Key': env.LIDARR_API_KEY, Accept: 'application/json' },
  });
  const status = asObject(response.data);
  const version = requiredString(status, 'version');
  return `authenticated, version ${version}`;
}

async function checkAppStatus(env: SmokeEnv): Promise<string> {
  const response = await request({
    method: 'GET',
    url: `${normalizeUrl(env.APP_URL!)}/api/status`,
    headers: { Accept: 'application/json' },
  });
  const status = asObject(response.data);
  if (status.app !== 'discoseerr') throw new Error('Unexpected /api/status app identifier');
  const integrations = asObject(status.integrations);
  const plex = requiredString(integrations, 'plex');
  const lidarr = requiredString(integrations, 'lidarr');
  return `Plex ${plex}, Lidarr ${lidarr}`;
}

async function checkSetupFields(env: SmokeEnv): Promise<string> {
  const appUrl = normalizeUrl(env.APP_URL!);
  const originHeaders = { Origin: appUrl, 'Content-Type': 'application/json' };
  const login = await request({
    method: 'POST',
    url: `${appUrl}/api/auth/plex`,
    headers: originHeaders,
    data: { authToken: env.PLEX_TOKEN },
  });
  asObject(login.data);
  const cookie = sessionCookie(login);
  const authenticatedHeaders = { ...originHeaders, Cookie: cookie };

  const settingsResponse = await request({
    method: 'GET',
    url: `${appUrl}/api/settings`,
    headers: { Cookie: cookie, Accept: 'application/json' },
  });
  const settingsEnvelope = asObject(settingsResponse.data);
  const settings = asObject(settingsEnvelope.settings);
  const setupFields = [
    'plexUrl',
    'plexToken',
    'lidarrUrl',
    'lidarrApiKey',
    'lidarrQualityProfileId',
    'lidarrMetadataProfileId',
    'lidarrRootFolderPath',
  ];
  const missingFields = setupFields.filter((field) => !(field in settings));
  if (missingFields.length) {
    throw new Error(`Setup settings omitted ${missingFields.join(', ')}`);
  }

  const plexResponse = await request({
    method: 'POST',
    url: `${appUrl}/api/settings/test-plex`,
    headers: authenticatedHeaders,
    data: { plexUrl: env.PLEX_URL, plexToken: env.PLEX_TOKEN },
  });
  const plexResult = asObject(plexResponse.data);
  if (plexResult.ok !== true) throw new Error('Application Plex identity check failed');
  const machineIdentifier = requiredString(plexResult, 'machineIdentifier');

  const lidarrResponse = await request({
    method: 'POST',
    url: `${appUrl}/api/settings/test-lidarr`,
    headers: authenticatedHeaders,
    data: { lidarrUrl: env.LIDARR_URL, lidarrApiKey: env.LIDARR_API_KEY },
  });
  const lidarrResult = asObject(lidarrResponse.data);
  if (lidarrResult.ok !== true) throw new Error('Application Lidarr authentication failed');
  const qualityProfiles = lidarrResult.qualityProfiles;
  const metadataProfiles = lidarrResult.metadataProfiles;
  const rootFolders = lidarrResult.rootFolders;
  if (
    !Array.isArray(qualityProfiles) ||
    !Array.isArray(metadataProfiles) ||
    !Array.isArray(rootFolders)
  ) {
    throw new Error('Setup Lidarr response omitted profile or root-folder fields');
  }
  const version = lidarrResult.version ? String(lidarrResult.version) : 'unknown';
  return `Plex machine ${machineIdentifier}; Lidarr ${version}; ${qualityProfiles.length} quality, ${metadataProfiles.length} metadata profiles, ${rootFolders.length} root folders loaded`;
}

export async function runLiveSmoke(env: SmokeEnv = process.env): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const checks: Array<[string, () => Promise<string>]> = [
    ['Plex identity', () => checkPlexIdentity(env)],
    ['Lidarr authentication', () => checkLidarrAuthentication(env)],
    ['Discoseerr /api/status', () => checkAppStatus(env)],
    ['Setup field loading', () => checkSetupFields(env)],
  ];

  for (const [name, run] of checks) {
    try {
      const detail = await run();
      results.push({ name, ok: true, detail });
      console.log(`PASS ${name}: ${detail}`);
    } catch (error) {
      const detail = errorDetail(error, env);
      results.push({ name, ok: false, detail });
      console.error(`FAIL ${name}: ${detail}`);
    }
  }
  return results;
}

async function main(): Promise<void> {
  await loadEnvIfPresent();
  const missing = REQUIRED_ENV.filter((key) => !usable(process.env[key]));
  if (missing.length) {
    console.log(`SKIP live integration smoke: missing ${missing.join(', ')}`);
    return;
  }

  const results = await runLiveSmoke(process.env);
  if (results.some((result) => !result.ok)) process.exitCode = 1;
}

const entryPoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : '';
if (import.meta.url === entryPoint) {
  main().catch((error) => {
    console.error(`FAIL live integration smoke: ${errorDetail(error, process.env)}`);
    process.exitCode = 1;
  });
}
