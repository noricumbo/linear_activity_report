import { LinearClient } from '@linear/sdk';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 1_000;
const RETRY_FETCH_BASE = Symbol.for('linear_client.retryFetchBase');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

function isRetryableError(error) {
  if (!error) return false;
  const name = error.name || '';
  const message = String(error.message || error);
  const code = error.code || error.cause?.code;

  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
    return true;
  }
  if (/timeout|network|ECONNRESET|socket hang up|fetch failed|503|502|504|429/i.test(message)) {
    return true;
  }
  if (/We'?ll be right back|technical difficulties|currently not accessible/i.test(message)) {
    return true;
  }
  return false;
}

/**
 * fetch wrapper with per-request timeout and retries for transient Linear outages.
 */
export function createRetryFetch(options = {}) {
  const envTimeout = parseInt(process.env.LINEAR_REQUEST_TIMEOUT_MS || '', 10);
  const envRetries = parseInt(process.env.LINEAR_REQUEST_RETRIES || '', 10);
  const envBaseDelay = parseInt(process.env.LINEAR_RETRY_BASE_MS || '', 10);

  const timeoutMs = options.timeoutMs
    ?? (Number.isFinite(envTimeout) ? envTimeout : DEFAULT_TIMEOUT_MS);
  const retries = options.retries
    ?? (Number.isFinite(envRetries) ? envRetries : DEFAULT_RETRIES);
  const baseDelayMs = options.baseDelayMs
    ?? (Number.isFinite(envBaseDelay) ? envBaseDelay : DEFAULT_RETRY_BASE_MS);

  const currentFetch = options.fetch ?? globalThis.fetch;
  const baseFetch = currentFetch?.[RETRY_FETCH_BASE] ?? currentFetch;

  async function fetchWithTimeoutAndRetry(url, init = {}) {
    let lastError;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = init.signal
          ? AbortSignal.any([init.signal, timeoutSignal])
          : timeoutSignal;

        const response = await baseFetch(url, { ...init, signal });
        const contentType = response.headers.get('content-type') || '';
        const looksLikeHtml = contentType.includes('text/html');
        const shouldRetryStatus = isRetryableStatus(response.status) || looksLikeHtml;

        if (shouldRetryStatus && attempt < retries) {
          await response.body?.cancel?.().catch(() => {});
          const retryAfter = response.headers.get('retry-after');
          const retryAfterMs = retryAfter && !Number.isNaN(Number(retryAfter))
            ? Number(retryAfter) * 1000
            : null;
          const delay = retryAfterMs ?? baseDelayMs * 2 ** attempt;
          const reason = looksLikeHtml
            ? 'maintenance/HTML response'
            : `HTTP ${response.status}`;
          console.warn(
            `⚠️  Linear API ${reason}; retry ${attempt + 1}/${retries} in ${Math.round(delay)}ms...`
          );
          await sleep(delay);
          continue;
        }

        return response;
      } catch (error) {
        lastError = error;
        if (!isRetryableError(error) || attempt >= retries) {
          if (error?.name === 'TimeoutError') {
            throw new Error(
              `Linear API request timed out after ${timeoutMs}ms ` +
              `(tried ${attempt + 1} time${attempt === 0 ? '' : 's'}). ` +
              `Try again later, or raise LINEAR_REQUEST_TIMEOUT_MS.`
            );
          }
          throw error;
        }

        const delay = baseDelayMs * 2 ** attempt;
        const label = error.name === 'TimeoutError'
          ? `timed out after ${timeoutMs}ms`
          : (error.message || error.name || 'network error');
        console.warn(
          `⚠️  Linear API ${label}; retry ${attempt + 1}/${retries} in ${Math.round(delay)}ms...`
        );
        await sleep(delay);
      }
    }

    throw lastError;
  }

  fetchWithTimeoutAndRetry[RETRY_FETCH_BASE] = baseFetch;
  return fetchWithTimeoutAndRetry;
}

/**
 * Shared Linear client used by report scripts.
 * Installs the timeout/retry fetch wrapper on globalThis.fetch because
 * @linear/sdk's LinearGraphQLClient always reads globalThis.fetch.
 */
export function createLinearClient() {
  const apiKey = process.env.LINEAR_API_KEY;
  const accessToken = process.env.LINEAR_ACCESS_TOKEN;

  if (!apiKey && !accessToken) {
    throw new Error('Please set either LINEAR_API_KEY or LINEAR_ACCESS_TOKEN in your .env file');
  }

  globalThis.fetch = createRetryFetch();
  const auth = apiKey ? { apiKey } : { accessToken };

  return new LinearClient(auth);
}
