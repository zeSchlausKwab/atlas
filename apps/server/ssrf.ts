import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";

const ipv4BlockList = new BlockList();
const ipv6BlockList = new BlockList();

// IPv4 non-public ranges: unspecified, loopback, RFC1918, CGNAT, link-local/metadata, multicast, reserved
ipv4BlockList.addSubnet("0.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("10.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("100.64.0.0", 10, "ipv4");
ipv4BlockList.addSubnet("127.0.0.0", 8, "ipv4");
ipv4BlockList.addSubnet("169.254.0.0", 16, "ipv4");
ipv4BlockList.addSubnet("172.16.0.0", 12, "ipv4");
ipv4BlockList.addSubnet("192.0.0.0", 24, "ipv4");
ipv4BlockList.addSubnet("192.168.0.0", 16, "ipv4");
ipv4BlockList.addSubnet("198.18.0.0", 15, "ipv4");
ipv4BlockList.addSubnet("224.0.0.0", 4, "ipv4");
ipv4BlockList.addSubnet("240.0.0.0", 4, "ipv4");

// IPv6 non-public ranges: unspecified, loopback, ULA, link-local, multicast, NAT64
// (IPv4-mapped ::ffff:* addresses are unwrapped and checked against ipv4BlockList so public IPv4 is never falsely blocked.)
ipv6BlockList.addSubnet("::", 128, "ipv6");
ipv6BlockList.addSubnet("::1", 128, "ipv6");
ipv6BlockList.addSubnet("fc00::", 7, "ipv6");
ipv6BlockList.addSubnet("fe80::", 10, "ipv6");
ipv6BlockList.addSubnet("ff00::", 8, "ipv6");
ipv6BlockList.addSubnet("64:ff9b::", 96, "ipv6");

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/** Extract IPv4 address from an IPv4-mapped IPv6 literal (`::ffff:a.b.c.d` or `::ffff:XXXX:YYYY`). */
function extractMappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const rest = lower.slice(7);
  if (isIP(rest) === 4) return rest;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = stripBrackets(rawIp.trim()).split("%")[0]!;
  const mapped = extractMappedIpv4(cleaned);
  if (mapped) return ipv4BlockList.check(mapped, "ipv4");
  const version = isIP(cleaned);
  if (version === 4) return ipv4BlockList.check(cleaned, "ipv4");
  if (version === 6) return ipv6BlockList.check(cleaned, "ipv6");
  return true;
}

export interface SsrfValidationOptions {
  /** Allow loopback/RFC1918/private addresses (for local development & integration tests). */
  allowPrivate?: boolean;
  /** Allowed URL protocols. Defaults to `["http:", "https:"]`. */
  protocols?: readonly string[];
  /** Optional custom DNS resolver (for deterministic unit testing). */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

/** Validate an outbound federation peer/provider URL against SSRF attacks. */
export async function validateOutboundUrl(
  raw: string,
  options: SsrfValidationOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  const protocols = options.protocols ?? ["http:", "https:"];
  if (!protocols.includes(url.protocol)) {
    throw new Error(
      `Disallowed URL scheme "${url.protocol}". Allowed schemes: ${protocols.join(", ")}`,
    );
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  const allowPrivate =
    options.allowPrivate ??
    process.env.ATLAS_FEDERATION_ALLOW_PRIVATE_PEERS === "1";
  const host = stripBrackets(url.hostname.toLowerCase());
  if (!host) throw new Error("URL must include a hostname");

  if (allowPrivate) return url;

  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(
      `Blocked private or metadata peer host: ${url.hostname}`,
    );
  }

  const literalVersion = isIP(host);
  if (literalVersion === 4 || literalVersion === 6) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(
        `Blocked private, loopback, or link-local peer address: ${host}`,
      );
    }
    return url;
  }

  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true, verbatim: true });
      return records.map((r) => r.address);
    });
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch (error) {
    throw new Error(
      `Could not resolve peer host ${host}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!addresses.length)
    throw new Error(`Peer host ${host} resolved to no addresses`);
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr)) {
      throw new Error(
        `Peer host ${host} resolved to a blocked private/internal IP (${addr})`,
      );
    }
  }
  return url;
}
