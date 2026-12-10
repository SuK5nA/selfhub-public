import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { serviceEndpointPattern } from '../../shared/dist/service-endpoint.js';
import type { ServiceProbeResult } from '../../shared/dist/services.js';

const timeoutMs = 5_000;
const maxAttempts = 4;
type ProbeError = NonNullable<Extract<ServiceProbeResult, { http_status: null }>['error_code']>;
type Attempt = { status: number } | { error: Exclude<ProbeError, 'dns'> };

function allowed(address: string) {
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    return first === 10 || first === 127 || (first === 192 && second === 168)
      || (first === 172 && second! >= 16 && second! <= 31);
  }
  if (isIP(address) === 6 && !address.includes('%')) {
    const normalized = new URL('http://[' + address + ']').hostname.slice(1, -1);
    return normalized === '::1' || /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(normalized);
  }
  return false;
}

async function resolveAddresses(host: string, signal: AbortSignal) {
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      lookup(host, { all: true }),
      new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function attemptProbe(url: URL, target: LookupAddress, signal: AbortSignal) {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Attempt>((resolve) => {
    // Pin the validated address and retain the original Host and TLS identity.
    const req = request(url, {
      method: 'GET', agent: false, family: target.family, signal,
      lookup(_hostname, _options, callback) { callback(null, target.address, target.family); },
    }, (response) => {
      const status = response.statusCode;
      resolve(status && status >= 100 && status <= 599 ? { status } : { error: 'invalid' });
      response.destroy();
    });
    req.once('error', (error: NodeJS.ErrnoException) => {
      if (signal.aborted || error.code === 'ETIMEDOUT') return resolve({ error: 'timeout' });
      if (error.code === 'ECONNREFUSED') return resolve({ error: 'refused' });
      if (/^(?:ERR_(?:TLS|SSL)|CERT_|DEPTH_|UNABLE_|SELF_SIGNED)/.test(error.code ?? '')) return resolve({ error: 'tls' });
      resolve({ error: 'invalid' });
    });
    req.end();
  });
}

export async function probeService(endpoint: string, external: AbortSignal): Promise<ServiceProbeResult> {
  const start = performance.now();
  const latency = () => Math.max(0, Math.round(performance.now() - start));
  const fail = (error_code: ProbeError): ServiceProbeResult => ({
    reachable: false, http_status: null, latency_ms: latency(), error_code,
  });
  if (endpoint.length > 2048 || !serviceEndpointPattern.test(endpoint)) return fail('invalid');
  let url: URL;
  try { url = new URL(endpoint); } catch { return fail('invalid'); }
  if (!url.hostname || url.username || url.password) return fail('invalid');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const signal = AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]);
  if (signal.aborted) return fail('timeout');
  let addresses;
  try { addresses = await resolveAddresses(host, signal); }
  catch { return fail(signal.aborted ? 'timeout' : 'dns'); }
  if (!addresses || signal.aborted) return fail('timeout');
  if (!addresses.length) return fail('dns');
  if (!addresses.every(({ address }) => allowed(address))) return fail('invalid');

  const unique = [...new Map(addresses.map((target) => [target.address, target])).values()];
  const ipv4 = unique.filter(({ family }) => family === 4);
  const ipv6 = unique.filter(({ family }) => family === 6);
  const candidates = [ipv4[0], ipv6[0], ...ipv4.slice(1), ...ipv6.slice(1)]
    .filter((target): target is LookupAddress => Boolean(target)).slice(0, maxAttempts);
  let lastError: ProbeError = 'invalid';
  for (const [index, target] of candidates.entries()) {
    const remaining = timeoutMs - (performance.now() - start);
    if (signal.aborted || remaining < 1) return fail('timeout');
    const attemptsLeft = candidates.length - index;
    const attemptSignal = attemptsLeft === 1 ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.floor(remaining / attemptsLeft)))]);
    const result: Attempt = await attemptProbe(url, target, attemptSignal).catch(() => ({ error: 'invalid' }));
    if ('status' in result) {
      const reachable = result.status >= 200 && result.status < 300;
      return reachable
        ? { reachable: true, http_status: result.status, latency_ms: latency(), error_code: null }
        : { reachable: false, http_status: result.status, latency_ms: latency(), error_code: 'http_error' };
    }
    lastError = result.error;
    if (lastError === 'tls') break;
  }
  return fail(signal.aborted ? 'timeout' : lastError);
}
