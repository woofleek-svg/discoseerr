import axios, {
  AxiosError,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { getOutboundLimiter } from '@/lib/outbound/limiter';

export { resetOutboundLimiterForTests } from '@/lib/outbound/limiter';

export interface OutboundRequestOptions {
  /** Explicit key for non-GET operations that are safe to coalesce. */
  coalesceKey?: string;
}

function normalizeForKey(value: unknown): unknown {
  if (value instanceof URLSearchParams) {
    return Array.from(value.entries()).sort(([a], [b]) => a.localeCompare(b));
  }
  if (Array.isArray(value)) return value.map(normalizeForKey);
  if (value && typeof value === 'object') {
    const candidate = value as { toJSON?: () => unknown };
    if (typeof candidate.toJSON === 'function') return normalizeForKey(candidate.toJSON());
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalizeForKey(entry)])
    );
  }
  return value;
}

function automaticGetKey(config: AxiosRequestConfig): string {
  return JSON.stringify({
    method: 'GET',
    url: config.url,
    params: normalizeForKey(config.params),
    headers: normalizeForKey(config.headers),
    responseType: config.responseType,
  });
}

/** Parses both delta-seconds and HTTP-date Retry-After forms. */
export function parseRetryAfterMs(raw: unknown, now = Date.now()): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null) return undefined;

  if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  }

  if (typeof value === 'string') {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return undefined;
}

/**
 * Executes an Axios request through the shared concurrency/rate/queue limiter.
 * GET requests coalesce automatically; mutations only coalesce with an
 * explicit idempotent key. Existing Axios status-validation behavior remains.
 */
export async function outboundRequest<T>(
  config: AxiosRequestConfig,
  options: OutboundRequestOptions = {}
): Promise<AxiosResponse<T>> {
  const method = (config.method ?? 'get').toUpperCase();
  const key =
    options.coalesceKey ?? (method === 'GET' ? automaticGetKey(config) : undefined);
  const validateStatus = config.validateStatus;
  const retryable = method === 'GET' || options.coalesceKey !== undefined;

  const response = await getOutboundLimiter().schedule(
    key,
    () =>
      axios.request<T>({
        ...config,
        method,
        validateStatus: () => true,
      }),
    retryable
      ? {
          shouldRetry: (result) => result.status === 429 || result.status === 503,
          retryAfterMs: (result) => parseRetryAfterMs(result.headers['retry-after']),
        }
      : undefined
  );

  const accepted = validateStatus
    ? validateStatus(response.status)
    : response.status >= 200 && response.status < 300;
  if (!accepted) {
    throw new AxiosError(
      `Request failed with status code ${response.status}`,
      String(response.status),
      config as InternalAxiosRequestConfig,
      response.request,
      response
    );
  }
  return response;
}
