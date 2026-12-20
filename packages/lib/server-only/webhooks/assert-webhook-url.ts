import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { withTimeout } from '../../utils/timeout';

const denied = new BlockList();
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  denied.addSubnet(address, prefix, 'ipv4');
}

for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  denied.addSubnet(address, prefix, 'ipv6');
}

const invalidDestination = () =>
  new AppError(AppErrorCode.WEBHOOK_INVALID_REQUEST, { message: 'Webhook requires a verified public destination' });

type Address = { address: string; family: number };
type Resolver = (hostname: string, options: { all: true; verbatim: true }) => Promise<Address | Address[]>;

const normalize = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

const isPublic = ({ address, family }: Address) => {
  if (family !== isIP(address)) return false;
  if (family === 4) return !denied.check(address, 'ipv4');
  return family === 6 && globalUnicast.check(address, 'ipv6') && !denied.check(address, 'ipv6');
};

export const resolveWebhookDestination = async (input: string, resolver: Resolver = lookup) => {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalidDestination();
  }

  const host = normalize(url.hostname);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  ) {
    throw invalidDestination();
  }

  const blocked = new Set(
    (process.env.NEXT_PRIVATE_WEBHOOK_DENIED_HOSTS ?? '').split(',').map((entry) => normalize(entry.trim())),
  );
  if (blocked.has(host)) throw invalidDestination();

  const family = isIP(host);
  const result = family
    ? { address: host, family }
    : await withTimeout(resolver(host, { all: true, verbatim: true }), 3000).catch(() => null);
  const addresses = result ? (Array.isArray(result) ? result : [result]) : [];

  if (!addresses.length || !addresses.every((entry) => isPublic(entry) && !blocked.has(normalize(entry.address))))
    throw invalidDestination();

  // Node retains the original HTTP Host and TLS identity. The socket resolver
  // only returns addresses checked for this delivery, including dual-stack fallback.
  const pinnedLookup: LookupFunction = (hostname, options, callback) => {
    const candidates = addresses.filter((entry) => !options.family || options.family === entry.family);
    const first = candidates[0];
    if (normalize(hostname) !== host || !first) {
      callback(invalidDestination(), []);
    } else if (options.all) {
      callback(null, candidates);
    } else {
      callback(null, first.address, first.family);
    }
  };

  return { url, pinnedLookup };
};

export const assertNotPrivateUrl = async (url: string, options?: { lookup?: Resolver }) => {
  await resolveWebhookDestination(url, options?.lookup);
};
