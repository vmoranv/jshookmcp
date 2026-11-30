import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { EventBus, ServerEventMap } from '@server/EventBus';
import { R } from '@server/domains/shared/ResponseBuilder';
import {
  parseOptionalString,
  parseNetworkAuthorization,
  clamp,
  roundMs,
  computeRttStats,
  resolveAuthorizedTransportTarget,
  resolveAuthorizedHostTarget,
} from './raw-helpers';
import { emitEvent, parseNumberArg } from './shared';
import { icmpProbe, traceroute, isIcmpAvailable } from '@native/IcmpProbe';

const PROBE_TYPE_VALUES = ['tcp', 'tls', 'http'] as const;
type ProbeType = (typeof PROBE_TYPE_VALUES)[number];

function parseProbeType(rawValue: unknown, fallback: ProbeType): ProbeType {
  const value = parseOptionalString(rawValue, 'probeType') ?? fallback;
  if (value === 'tcp' || value === 'tls' || value === 'http') {
    return value;
  }
  throw new Error('probeType must be one of: tcp, tls, http');
}

function readEnv(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function isNoProxyHost(hostname: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const host = hostname.toLowerCase();
  return noProxy
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => {
      if (entry === '*') return true;
      if (entry.includes('/')) return false; // CIDR entries are ignored for hostnames.
      const clean = entry.replace(/^\./, '');
      return host === clean || host.endsWith(`.${clean}`);
    });
}

/**
 * Resolve the proxy used by latency probes.
 *
 * Raw TCP/TLS probes intentionally stay direct: measuring a proxy's RTT would
 * not answer the question the tool asks. HTTP probes, however, must follow the
 * same egress path as curl/browsers or a blocked direct route reports false
 * timeouts while the machine's configured proxy works.
 */
function resolveProbeProxy(hostname: string, useHttps: boolean): string | undefined {
  if (
    isNoProxyHost(
      hostname,
      readEnv('NO_PROXY') ?? readEnv('no_proxy') ?? readEnv('ALL_PROXY_BYPASS'),
    )
  ) {
    return undefined;
  }
  const raw = useHttps
    ? (readEnv('HTTPS_PROXY') ?? readEnv('https_proxy'))
    : (readEnv('HTTP_PROXY') ?? readEnv('http_proxy'));
  const candidate = raw ?? readEnv('ALL_PROXY') ?? readEnv('all_proxy');
  if (!candidate) return undefined;
  try {
    const proxy = new URL(candidate);
    return proxy.protocol === 'http:' || proxy.protocol === 'https:' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactProxyUrl(proxyUrl: string | undefined): string | undefined {
  if (!proxyUrl) return undefined;
  try {
    const proxy = new URL(proxyUrl);
    return `${proxy.protocol}//${proxy.host}`;
  } catch {
    return undefined;
  }
}

function isLookupAllOptions(value: unknown): value is { all: true } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'all' in value &&
    (value as { all?: unknown }).all === true
  );
}

type PinnedLookupOneCallback = (
  error: NodeJS.ErrnoException | null,
  address: string,
  family: number,
) => void;

type PinnedLookupAllCallback = (
  error: NodeJS.ErrnoException | null,
  addresses: Array<{ address: string; family: number }>,
) => void;

export class RawLatencyHandlers {
  private readonly eventBus?: EventBus<ServerEventMap>;
  constructor(eventBus?: EventBus<ServerEventMap>) {
    this.eventBus = eventBus;
  }

  async handleNetworkRttMeasure(args: Record<string, unknown>) {
    const urlRaw = parseOptionalString(args.url, 'url');
    if (!urlRaw) {
      throw new Error('url is required');
    }

    const probeType = parseProbeType(args.probeType, 'tcp');

    const iterations = clamp(
      args.iterations !== undefined
        ? parseNumberArg(args.iterations, { defaultValue: 5, min: 1, integer: true })
        : 5,
      1,
      50,
    );
    const timeoutMs = clamp(
      args.timeoutMs !== undefined
        ? parseNumberArg(args.timeoutMs, { defaultValue: 5000, min: 100, integer: true })
        : 5000,
      100,
      30000,
    );
    const authorization = parseNetworkAuthorization(args.authorization);
    const { url, target } = await resolveAuthorizedTransportTarget(
      urlRaw,
      authorization,
      'RTT measurement',
    );

    const hostname = target.hostname;
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const resolvedIp = target.resolvedAddress ?? hostname;
    const useHttps = url.protocol === 'https:';
    const proxyUrl = probeType === 'http' ? resolveProbeProxy(hostname, useHttps) : undefined;
    const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl, { keepAlive: true }) : undefined;
    const samples: number[] = [];
    const errors: string[] = [];

    try {
      for (let index = 0; index < iterations; index += 1) {
        try {
          const rtt = await this.measureSingleRtt(
            hostname,
            resolvedIp,
            port,
            probeType,
            timeoutMs,
            useHttps,
            proxyAgent,
          );
          samples.push(rtt);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      proxyAgent?.destroy();
    }

    const stats = computeRttStats(samples);

    emitEvent(this.eventBus, 'network:rtt_measured', {
      url: urlRaw,
      probeType,
      iterations,
      successCount: samples.length,
      errorCount: errors.length,
      stats,
      timestamp: new Date().toISOString(),
    });

    return R.ok()
      .merge({
        target: {
          hostname,
          port,
          resolvedIp,
          probeType,
          ...(proxyUrl ? { proxy: redactProxyUrl(proxyUrl) } : {}),
        },
        stats,
        samples,
        errors: errors.length > 0 ? errors : undefined,
        timestamp: new Date().toISOString(),
      })
      .json();
  }

  async handleNetworkTraceroute(args: Record<string, unknown>) {
    try {
      if (!isIcmpAvailable()) {
        return R.text(
          'ICMP traceroute not available on this platform (Windows: native API, Linux/macOS: requires ' +
            'root/CAP_NET_RAW)',
          true,
        );
      }
      const target = parseOptionalString(args.target, 'target');
      if (!target) {
        return R.text('target is required', true);
      }
      const authorization = parseNetworkAuthorization(args.authorization);
      let resolvedTarget: string;
      try {
        resolvedTarget = await resolveAuthorizedHostTarget(target, authorization, 'Traceroute');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return R.fail(message).json();
      }
      const maxHops = clamp(
        args.maxHops !== undefined
          ? parseNumberArg(args.maxHops, { defaultValue: 30, min: 1, integer: true })
          : 30,
        1,
        64,
      );
      const timeout = clamp(
        args.timeout !== undefined
          ? parseNumberArg(args.timeout, { defaultValue: 5000, min: 100, integer: true })
          : 5000,
        100,
        30000,
      );
      const packetSize = clamp(
        args.packetSize !== undefined
          ? parseNumberArg(args.packetSize, { defaultValue: 32, min: 8, integer: true })
          : 32,
        8,
        65500,
      );

      const result = await traceroute({ target: resolvedTarget, maxHops, timeout, packetSize });
      return R.ok()
        .merge({ resolvedFrom: target })
        .json(result as unknown as Record<string, unknown>);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return R.fail(`Traceroute failed: ${message}`).json();
    }
  }

  async handleNetworkLatencyStats(args: Record<string, unknown>) {
    const urlRaw = parseOptionalString(args.url, 'url');
    if (!urlRaw) {
      return R.text('url is required', true);
    }

    let probeType: ProbeType;
    try {
      probeType = parseProbeType(args.probeType, 'http');
    } catch (error) {
      return R.text(
        error instanceof Error
          ? `Invalid probeType: "${String(args.probeType)}". Expected one of: tcp, tls, http`
          : 'Invalid probeType',
        true,
      );
    }

    const iterations = clamp(
      args.iterations !== undefined
        ? parseNumberArg(args.iterations, { defaultValue: 20, min: 5, integer: true })
        : 20,
      5,
      100,
    );
    const concurrency = clamp(
      args.concurrency !== undefined
        ? parseNumberArg(args.concurrency, { defaultValue: 5, min: 1, integer: true })
        : 5,
      1,
      20,
    );
    const timeoutMs = clamp(
      args.timeoutMs !== undefined
        ? parseNumberArg(args.timeoutMs, { defaultValue: 5000, min: 100, integer: true })
        : 5000,
      100,
      30000,
    );

    const authorization = parseNetworkAuthorization(args.authorization);
    const { url, target } = await resolveAuthorizedTransportTarget(
      urlRaw,
      authorization,
      'Latency stats',
    );

    const hostname = target.hostname;
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const resolvedIp = target.resolvedAddress ?? hostname;
    const useHttps = url.protocol === 'https:';
    const proxyUrl = probeType === 'http' ? resolveProbeProxy(hostname, useHttps) : undefined;
    const proxyAgent = proxyUrl
      ? new HttpsProxyAgent(proxyUrl, { keepAlive: true, maxSockets: concurrency })
      : undefined;
    const samples: number[] = [];
    const errors: string[] = [];

    try {
      for (let i = 0; i < iterations; i += concurrency) {
        const batch = Array.from(
          { length: Math.min(concurrency, iterations - i) },
          (_, idx) => idx + i,
        );
        const results = await Promise.allSettled(
          batch.map(() =>
            this.measureSingleRtt(
              hostname,
              resolvedIp,
              port,
              probeType,
              timeoutMs,
              useHttps,
              proxyAgent,
            ),
          ),
        );
        for (const result of results) {
          if (result.status === 'fulfilled') {
            samples.push(result.value);
          } else {
            errors.push(
              result.reason instanceof Error ? result.reason.message : String(result.reason),
            );
          }
        }
      }
    } finally {
      proxyAgent?.destroy();
    }

    const stats = computeRttStats(samples);

    return R.ok().json({
      url: urlRaw,
      target: {
        hostname,
        port,
        resolvedIp,
        probeType,
        ...(proxyUrl ? { proxy: redactProxyUrl(proxyUrl) } : {}),
      },
      iterations,
      concurrency,
      stats,
      successCount: samples.length,
      errorCount: errors.length,
      errors: errors.length > 0 ? errors : undefined,
    });
  }

  async handleNetworkIcmpProbe(args: Record<string, unknown>) {
    try {
      if (!isIcmpAvailable()) {
        return R.text(
          'ICMP probe not available on this platform (Windows: native API, Linux/macOS: requires root/CAP_NET_RAW)',
          true,
        );
      }
      const target = parseOptionalString(args.target, 'target');
      if (!target) {
        return R.text('target is required', true);
      }
      const authorization = parseNetworkAuthorization(args.authorization);
      let resolvedTarget: string;
      try {
        resolvedTarget = await resolveAuthorizedHostTarget(target, authorization, 'ICMP probe');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return R.fail(message).json();
      }
      const ttl = clamp(
        args.ttl !== undefined
          ? parseNumberArg(args.ttl, { defaultValue: 128, min: 1, integer: true })
          : 128,
        1,
        255,
      );
      const timeout = clamp(
        args.timeout !== undefined
          ? parseNumberArg(args.timeout, { defaultValue: 5000, min: 100, integer: true })
          : 5000,
        100,
        30000,
      );
      const packetSize = clamp(
        args.packetSize !== undefined
          ? parseNumberArg(args.packetSize, { defaultValue: 32, min: 8, integer: true })
          : 32,
        8,
        65500,
      );

      const result = await icmpProbe({ target: resolvedTarget, ttl, packetSize, timeout });
      return R.ok()
        .merge({ resolvedFrom: target })
        .json(result as unknown as Record<string, unknown>);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return R.fail(`ICMP probe failed: ${message}`).json();
    }
  }

  measureSingleRtt(
    hostname: string,
    address: string,
    port: number,
    probeType: 'tcp' | 'tls' | 'http',
    timeoutMs: number,
    useHttps: boolean,
    agent?: http.Agent,
  ): Promise<number> {
    switch (probeType) {
      case 'tcp':
        return this.probeTcp(address, port, timeoutMs);
      case 'tls':
        return this.probeTls(hostname, address, port, timeoutMs);
      case 'http':
        return agent
          ? this.probeHttp(hostname, address, port, timeoutMs, useHttps, agent)
          : this.probeHttp(hostname, address, port, timeoutMs, useHttps);
    }
  }

  createPinnedLookup(address: string): net.LookupFunction {
    const family = net.isIP(address) === 6 ? 6 : 4;
    return (
      _hostname: string,
      optionsOrCallback: unknown,
      maybeCallback?: PinnedLookupOneCallback | PinnedLookupAllCallback,
    ): void => {
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
      if (!callback) {
        return;
      }
      if (isLookupAllOptions(optionsOrCallback)) {
        (callback as PinnedLookupAllCallback)(null, [{ address, family }]);
        return;
      }
      (callback as PinnedLookupOneCallback)(null, address, family);
    };
  }

  probeTcp(host: string, port: number, timeoutMs: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const start = performance.now();
      let settled = false;
      let socket: net.Socket | null = null;
      // Same settled guard as probeTls/probeHttp: the timeout path must also
      // destroy the socket, otherwise a slow-connecting socket leaks past the
      // timeout and the timer keeps the process alive.
      const finish = (callback: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket?.destroy();
        callback();
      };
      const timer = setTimeout(
        () => finish(() => reject(new Error(`TCP probe timed out after ${timeoutMs}ms`))),
        timeoutMs,
      );
      socket = net.createConnection({ host, port }, () => {
        finish(() => resolve(roundMs(performance.now() - start)));
      });
      socket.on('error', (err) => {
        finish(() => reject(err));
      });
    });
  }

  probeTls(hostname: string, address: string, port: number, timeoutMs: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const start = performance.now();
      let settled = false;
      let socket: tls.TLSSocket | null = null;
      const finish = (callback: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket?.destroy();
        callback();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`TLS probe timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      socket = tls.connect(
        {
          host: hostname,
          port,
          lookup: this.createPinnedLookup(address),
          ...(net.isIP(hostname) === 0 ? { servername: hostname } : {}),
        },
        () => {
          finish(() => resolve(roundMs(performance.now() - start)));
        },
      );
      socket.on('error', (err) => {
        finish(() => reject(err));
      });
    });
  }

  probeHttp(
    hostname: string,
    address: string,
    port: number,
    timeoutMs: number,
    useHttps: boolean,
    agent?: http.Agent,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const start = performance.now();
      let settled = false;
      let request: http.ClientRequest | null = null;
      const finish = (callback: () => void, destroyRequest = true): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        // On success keep an agent-managed socket alive so repeated probes reuse
        // the proxy/TLS connection instead of reconnecting into a flaky route.
        if (destroyRequest) request?.destroy();
        callback();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`HTTP probe timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      const requestFactory = useHttps ? https.request : http.request;
      request = requestFactory(
        {
          host: hostname,
          port,
          path: '/',
          method: 'HEAD',
          headers: {
            'user-agent': 'jshookmcp-latency-probe/1.0',
            accept: '*/*',
          },
          lookup: this.createPinnedLookup(address),
          ...(agent ? { agent } : {}),
          ...(useHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
        },
        (response) => {
          response.resume();
          finish(() => resolve(roundMs(performance.now() - start)), false);
        },
      );
      request.on('error', (error) => {
        finish(() => reject(error));
      });
      request.end();
    });
  }
}
