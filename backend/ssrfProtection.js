import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";

/**
 * Parses a dotted-quad IPv4 address string into an array of 4 octet numbers,
 * or null if invalid. Strict octal parsing rejects ambiguous digits like "08" or "09".
 */
export function parseIPv4(ip) {
  if (typeof ip !== "string") return null;
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;

  const octets = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) {
      // Strict octal notation only (digits 0-7); reject invalid octal like "08"/"09"
      if (!/^0[0-7]+$/.test(part)) return null;
      const parsed = parseInt(part, 8);
      if (Number.isNaN(parsed) || parsed < 0 || parsed > 255) return null;
      octets.push(parsed);
      continue;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return octets;
}

/**
 * Parses a POSIX/inet_aton style IPv4 literal (1-4 parts, decimal/octal/hex).
 * Returns:
 * - { octets: [a, b, c, d] } when valid
 * - { invalid: true, reason } when the input looks numeric/obfuscated IPv4 but is malformed (e.g. invalid octal "08")
 * - null when the input is not an IPv4-like numeric string (e.g. a normal domain name)
 */
function parseFlexibleIPv4(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!trimmed) return null;

  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4) return null;

  // Every segment must be decimal, octal, or hex numeric; otherwise it's a normal hostname
  if (!parts.every((p) => /^(0[xX][0-9a-fA-F]+|\d+)$/.test(p))) {
    return null;
  }

  const values = [];
  for (const part of parts) {
    let val;
    if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
      val = parseInt(part, 16);
    } else if (part.length > 1 && part.startsWith("0")) {
      if (!/^0[0-7]+$/.test(part)) {
        return { invalid: true, reason: `Invalid octal octet "${part}" in IPv4 address` };
      }
      val = parseInt(part, 8);
    } else {
      val = Number(part);
    }

    if (!Number.isSafeInteger(val) || val < 0) {
      return { invalid: true, reason: `Invalid IPv4 segment "${part}"` };
    }
    values.push(val);
  }

  if (values.length === 1) {
    const [a] = values;
    if (a > 0xffffffff) return { invalid: true, reason: "IPv4 integer value out of range" };
    return {
      octets: [(a >>> 24) & 0xff, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff],
    };
  }
  if (values.length === 2) {
    const [a, b] = values;
    if (a > 0xff || b > 0xffffff) return { invalid: true, reason: "Short-form IPv4 value out of range" };
    return {
      octets: [a, (b >>> 16) & 0xff, (b >>> 8) & 0xff, b & 0xff],
    };
  }
  if (values.length === 3) {
    const [a, b, c] = values;
    if (a > 0xff || b > 0xff || c > 0xffff) return { invalid: true, reason: "Short-form IPv4 value out of range" };
    return {
      octets: [a, b, (c >>> 8) & 0xff, c & 0xff],
    };
  }
  if (values.some((v) => v > 0xff)) {
    return { invalid: true, reason: "IPv4 octet out of range" };
  }
  return { octets: values };
}

/**
 * Checks whether an IPv4 address (as 4 octets [a, b, c, d]) falls into
 * private, loopback, link-local, multicast, or reserved ranges.
 */
export function isPrivateOrReservedIPv4(octets) {
  if (!Array.isArray(octets) || octets.length !== 4) {
    return { blocked: true, reason: "Invalid IPv4 address" };
  }
  const [a, b, c] = octets;

  // 0.0.0.0/8 - "This host on this network" (RFC 1122)
  if (a === 0) return { blocked: true, reason: "Current network (0.0.0.0/8)" };

  // 10.0.0.0/8 - Private-Use (RFC 1918)
  if (a === 10) return { blocked: true, reason: "Private network (10.0.0.0/8)" };

  // 100.64.0.0/10 - Shared Address Space / CGNAT (RFC 6598: 100.64.0.0 - 100.127.255.255)
  if (a === 100 && b >= 64 && b <= 127) {
    return { blocked: true, reason: "Carrier-Grade NAT (100.64.0.0/10)" };
  }

  // 127.0.0.0/8 - Loopback (RFC 1122)
  if (a === 127) return { blocked: true, reason: "Loopback address (127.0.0.0/8)" };

  // 169.254.0.0/16 - Link-Local / Cloud Metadata (RFC 3927)
  if (a === 169 && b === 254) {
    return { blocked: true, reason: "Link-Local / Cloud metadata (169.254.0.0/16)" };
  }

  // 172.16.0.0/12 - Private-Use (RFC 1918: 172.16.0.0 - 172.31.255.255)
  if (a === 172 && b >= 16 && b <= 31) {
    return { blocked: true, reason: "Private network (172.16.0.0/12)" };
  }

  // 192.0.0.0/24 - IETF Protocol Assignments (RFC 6890)
  if (a === 192 && b === 0 && c === 0) {
    return { blocked: true, reason: "IETF protocol assignments (192.0.0.0/24)" };
  }

  // 192.0.2.0/24 - Documentation TEST-NET-1 (RFC 5737)
  if (a === 192 && b === 0 && c === 2) {
    return { blocked: true, reason: "Documentation network TEST-NET-1 (192.0.2.0/24)" };
  }

  // 192.88.99.0/24 - 6to4 Relay Anycast (RFC 3068 / RFC 7526)
  if (a === 192 && b === 88 && c === 99) {
    return { blocked: true, reason: "6to4 relay anycast (192.88.99.0/24)" };
  }

  // 192.168.0.0/16 - Private-Use (RFC 1918)
  if (a === 192 && b === 168) {
    return { blocked: true, reason: "Private network (192.168.0.0/16)" };
  }

  // 198.18.0.0/15 - Benchmarking (RFC 2544: 198.18.0.0 - 198.19.255.255)
  if (a === 198 && (b === 18 || b === 19)) {
    return { blocked: true, reason: "Benchmarking network (198.18.0.0/15)" };
  }

  // 198.51.100.0/24 - Documentation TEST-NET-2 (RFC 5737)
  if (a === 198 && b === 51 && c === 100) {
    return { blocked: true, reason: "Documentation network TEST-NET-2 (198.51.100.0/24)" };
  }

  // 203.0.113.0/24 - Documentation TEST-NET-3 (RFC 5737)
  if (a === 203 && b === 0 && c === 113) {
    return { blocked: true, reason: "Documentation network TEST-NET-3 (203.0.113.0/24)" };
  }

  // 224.0.0.0/4 - Multicast (RFC 5771: 224.0.0.0 - 239.255.255.255)
  if (a >= 224 && a <= 239) {
    return { blocked: true, reason: "Multicast address (224.0.0.0/4)" };
  }

  // 240.0.0.0/4 - Reserved for future use (RFC 1112: 240.0.0.0 - 255.255.255.255)
  if (a >= 240) {
    return { blocked: true, reason: "Reserved / Broadcast address (240.0.0.0/4)" };
  }

  return { blocked: false };
}

/**
 * Parses an IPv6 address string into an array of eight 16-bit numbers (0 - 0xffff),
 * or null if invalid. Handles :: compression and embedded IPv4.
 */
export function parseIPv6(ip) {
  if (typeof ip !== "string") return null;
  // Strip optional zone ID (e.g. %eth0)
  const cleanIp = ip.trim().split("%")[0];
  const parts = cleanIp.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];

  // Check for embedded IPv4 in the last segment (e.g. ::ffff:192.168.1.1)
  let embeddedIPv4 = null;
  const lastSegment = right.length > 0 ? right[right.length - 1] : left[left.length - 1];
  if (lastSegment && lastSegment.includes(".")) {
    embeddedIPv4 = lastSegment;
    if (right.length > 0) right.pop();
    else left.pop();
  }

  const expectedWords = embeddedIPv4 ? 6 : 8;
  const currentWords = left.length + right.length;
  if (currentWords > expectedWords) return null;
  if (parts.length === 1 && currentWords !== expectedWords) return null;

  const missingWords = expectedWords - currentWords;
  const middle = new Array(missingWords).fill("0");
  const hexParts = [...left, ...middle, ...right];

  if (embeddedIPv4) {
    const octets = parseIPv4(embeddedIPv4);
    if (!octets) return null;
    hexParts.push(((octets[0] << 8) | octets[1]).toString(16));
    hexParts.push(((octets[2] << 8) | octets[3]).toString(16));
  }

  if (hexParts.length !== 8) return null;

  const words = [];
  for (const part of hexParts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

/**
 * Checks whether an IPv6 address (as eight 16-bit numbers) falls into
 * private, loopback, link-local, multicast, or reserved ranges.
 */
export function isPrivateOrReservedIPv6(words) {
  if (!Array.isArray(words) || words.length !== 8) {
    return { blocked: true, reason: "Invalid IPv6 address" };
  }

  // ::/128 - Unspecified
  const isUnspecified = words.every((w) => w === 0);
  if (isUnspecified) return { blocked: true, reason: "Unspecified IPv6 address (::)" };

  // ::1/128 - Loopback
  const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
  if (isLoopback) return { blocked: true, reason: "IPv6 loopback address (::1)" };

  // ::ffff:0:0/96 - IPv4-mapped IPv6
  const isIPv4Mapped = words.slice(0, 4).every((w) => w === 0) && words[4] === 0 && words[5] === 0xffff;
  if (isIPv4Mapped) {
    const embeddedIPv4 = [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
    const check = isPrivateOrReservedIPv4(embeddedIPv4);
    if (check.blocked) {
      return { blocked: true, reason: `IPv4-mapped IPv6 pointing to ${check.reason}` };
    }
    return { blocked: false };
  }

  // ::/96 - IPv4-compatible IPv6 (deprecated)
  const isIPv4Compat = words.slice(0, 6).every((w) => w === 0) && (words[6] !== 0 || words[7] > 1);
  if (isIPv4Compat) {
    const embeddedIPv4 = [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
    const check = isPrivateOrReservedIPv4(embeddedIPv4);
    if (check.blocked) {
      return { blocked: true, reason: `IPv4-compatible IPv6 pointing to ${check.reason}` };
    }
  }

  // 64:ff9b::/96 - IPv4/IPv6 translation (RFC 6052)
  if (words[0] === 0x0064 && words[1] === 0xff9b && words.slice(2, 6).every((w) => w === 0)) {
    const embeddedIPv4 = [
      (words[6] >> 8) & 0xff,
      words[6] & 0xff,
      (words[7] >> 8) & 0xff,
      words[7] & 0xff,
    ];
    const check = isPrivateOrReservedIPv4(embeddedIPv4);
    if (check.blocked) {
      return { blocked: true, reason: `IPv4/IPv6 translation pointing to ${check.reason}` };
    }
  }

  // 2002::/16 - 6to4 encapsulation (RFC 3056)
  if (words[0] === 0x2002) {
    const embeddedIPv4 = [
      (words[1] >> 8) & 0xff,
      words[1] & 0xff,
      (words[2] >> 8) & 0xff,
      words[2] & 0xff,
    ];
    const check = isPrivateOrReservedIPv4(embeddedIPv4);
    if (check.blocked) {
      return { blocked: true, reason: `6to4 encapsulation pointing to ${check.reason}` };
    }
  }

  // fc00::/7 - Unique Local Addresses / ULA (RFC 4193: covers fc00::/8 and fd00::/8)
  if ((words[0] & 0xfe00) === 0xfc00) {
    return { blocked: true, reason: "IPv6 Unique Local Address (fc00::/7)" };
  }

  // fe80::/10 - Link-Local Unicast (RFC 4291: fe80:: to febf::)
  if ((words[0] & 0xffc0) === 0xfe80) {
    return { blocked: true, reason: "IPv6 Link-Local address (fe80::/10)" };
  }

  // ff00::/8 - Multicast (RFC 4291)
  if ((words[0] & 0xff00) === 0xff00) {
    return { blocked: true, reason: "IPv6 Multicast address (ff00::/8)" };
  }

  // 100::/64 - Discard-only prefix (RFC 6666)
  if (words[0] === 0x0100 && words.slice(1, 4).every((w) => w === 0)) {
    return { blocked: true, reason: "IPv6 Discard-only prefix (100::/64)" };
  }

  // 2001:db8::/32 - Documentation (RFC 3849)
  if (words[0] === 0x2001 && words[1] === 0x0db8) {
    return { blocked: true, reason: "IPv6 Documentation prefix (2001:db8::/32)" };
  }

  return { blocked: false };
}

/**
 * Validates any IP string (IPv4 or IPv6) and returns whether it is forbidden.
 */
export function isPrivateOrReservedIP(ip) {
  if (typeof ip !== "string") return { blocked: true, reason: "Invalid IP" };
  const trimmed = ip.trim().replace(/^\[|\]$/g, "");

  // Try strict or obfuscated IPv4 (decimal, octal, hex, short-form, dword)
  const flexibleIPv4 = parseFlexibleIPv4(trimmed);
  if (flexibleIPv4) {
    if (flexibleIPv4.invalid) {
      return { blocked: true, reason: flexibleIPv4.reason };
    }
    return isPrivateOrReservedIPv4(flexibleIPv4.octets);
  }

  // Try IPv6
  const ipv6Words = parseIPv6(trimmed);
  if (ipv6Words) {
    return isPrivateOrReservedIPv6(ipv6Words);
  }

  return { blocked: true, reason: "Unrecognized or invalid IP format" };
}

// Blocked domain names and suffixes
const FORBIDDEN_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "local",
  "broadcasthost",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

const FORBIDDEN_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".corp",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".metadata.google.internal",
];

/**
 * Validates a hostname string for SSRF risks (before DNS lookup).
 */
export function isForbiddenHostname(hostname) {
  if (typeof hostname !== "string" || !hostname.trim()) {
    return { blocked: true, reason: "Empty hostname" };
  }

  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

  if (FORBIDDEN_HOSTNAMES.has(normalized)) {
    return { blocked: true, reason: `Forbidden hostname: ${normalized}` };
  }

  for (const suffix of FORBIDDEN_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return { blocked: true, reason: `Forbidden private domain suffix: ${suffix}` };
    }
  }

  // If normalized hostname is directly an IP address (IPv4/IPv6 or obfuscated/short-form/octal/hex IPv4)
  if (net.isIP(normalized) || parseFlexibleIPv4(normalized)) {
    return isPrivateOrReservedIP(normalized);
  }

  return { blocked: false };
}

/**
 * Validates a monitor URL for SSRF vulnerabilities and protocol correctness.
 * Performs syntactic checks and pre-flight DNS resolution of all IP records.
 */
export async function validateMonitorUrl(urlString) {
  if (typeof urlString !== "string" || !urlString.trim()) {
    return { isValid: false, error: "URL is required" };
  }

  const trimmed = urlString.trim();
  if (trimmed.length > 2048) {
    return { isValid: false, error: "URL exceeds maximum length of 2048 characters" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { isValid: false, error: "Invalid URL format" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { isValid: false, error: "URL must use HTTP or HTTPS protocol" };
  }

  if (parsed.username || parsed.password) {
    return { isValid: false, error: "Credentials in URL are not allowed" };
  }

  const hostCheck = isForbiddenHostname(parsed.hostname);
  if (hostCheck.blocked) {
    return {
      isValid: false,
      error: `Invalid URL: Destination ${hostCheck.reason}`,
    };
  }

  // Validate port if explicitly supplied
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { isValid: false, error: "Invalid port number" };
    }
  }

  // If hostname is not a literal IP, resolve DNS and validate all addresses
  const cleanHostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!net.isIP(cleanHostname)) {
    try {
      const addresses = await dns.lookup(cleanHostname, { all: true, verbatim: true });
      if (!addresses || addresses.length === 0) {
        return { isValid: false, error: "Host resolution failed: No IP addresses returned" };
      }

      for (const record of addresses) {
        const ipCheck = isPrivateOrReservedIP(record.address);
        if (ipCheck.blocked) {
          return {
            isValid: false,
            error: `Invalid URL: Domain resolves to private or reserved IP (${ipCheck.reason})`,
          };
        }
      }
    } catch (err) {
      return {
        isValid: false,
        error: `Could not resolve domain: ${err.code || err.message}`,
      };
    }
  }

  return { isValid: true, parsedUrl: parsed };
}

/**
 * Performs a secure HTTP/HTTPS request preventing SSRF, DNS Rebinding,
 * and malicious redirects to private/internal networks.
 *
 * DNS Rebinding Prevention:
 * The destination host is resolved and validated, then the socket connects
 * directly to the validated IP while passing the original Host header and TLS SNI.
 *
 * Redirect Protection:
 * Redirects are handled manually up to maxRedirects (default 5). Each redirect
 * target is fully re-validated before connecting.
 */
function createAbortError(message = "The operation was aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

/**
 * Safely closes a monitoring HTTP response stream and its underlying request socket
 * so slow-drip or unbounded response bodies cannot leak sockets or bandwidth.
 */
function closeResponseStream(response) {
  const stream = response?.stream;
  const req = response?.req;

  if (stream) {
    if (typeof stream.on === "function") {
      // Prevent unhandled 'error' events triggered while tearing down an active response
      stream.on("error", () => {});
    }
    if (typeof stream.destroy === "function") {
      try {
        stream.destroy();
      } catch {
        // Ignore teardown errors on already-closed streams
      }
    } else if (typeof stream.resume === "function") {
      try {
        stream.resume();
      } catch {
        // Ignore
      }
    }
  }

  if (req && typeof req.destroy === "function" && !req.destroyed) {
    try {
      req.destroy();
    } catch {
      // Ignore teardown errors on already-closed requests
    }
  }
}

export async function safeHttpRequest(targetUrl, options = {}) {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 10000;
  const startTime = Date.now();

  let currentUrl = targetUrl;
  let redirectsCount = 0;

  while (redirectsCount <= maxRedirects) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    const elapsed = Date.now() - startTime;
    const remainingTime = Math.max(500, timeoutMs - elapsed);
    if (elapsed >= timeoutMs) {
      throw new Error("Request timed out");
    }

    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`Invalid URL encountered: ${currentUrl}`);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Forbidden protocol: ${parsed.protocol}`);
    }

    if (parsed.username || parsed.password) {
      throw new Error("Credentials in URL are forbidden");
    }

    const hostCheck = isForbiddenHostname(parsed.hostname);
    if (hostCheck.blocked) {
      throw new Error(`Forbidden destination: ${hostCheck.reason}`);
    }

    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
    let candidateIps = [];

    if (!net.isIP(cleanHost)) {
      // Resolve hostname to IP and check ALL records
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      const lookupFn = options.dnsLookupFn || dns.lookup;
      const addresses = await lookupFn(cleanHost, { all: true, verbatim: true });
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (!addresses || addresses.length === 0) {
        throw new Error(`DNS lookup returned no addresses for ${cleanHost}`);
      }

      for (const record of addresses) {
        const check = isPrivateOrReservedIP(record.address);
        if (check.blocked) {
          throw new Error(`DNS record ${record.address} for ${cleanHost} is forbidden: ${check.reason}`);
        }
      }

      // Group into IPv4 and IPv6, preferring IPv4 for compatibility
      const preferIPv4 = options.preferIPv4 ?? true;
      if (preferIPv4) {
        const ipv4 = addresses.filter((r) => r.family === 4).map((r) => r.address);
        const ipv6 = addresses.filter((r) => r.family === 6).map((r) => r.address);
        candidateIps = Array.from(new Set([...ipv4, ...ipv6]));
      } else {
        candidateIps = Array.from(new Set(addresses.map((r) => r.address)));
      }
    } else {
      const check = isPrivateOrReservedIP(cleanHost);
      if (check.blocked) {
        throw new Error(`IP ${cleanHost} is forbidden: ${check.reason}`);
      }
      candidateIps = [cleanHost];
    }

    const isHttps = parsed.protocol === "https:";
    const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);
    const clientModule = options.clientModule || (isHttps ? https : http);

    let response = null;
    let lastConnectError = null;

    // Connect directly to validated IP addresses with safe IPv4/IPv6 fallback
    for (let i = 0; i < candidateIps.length; i++) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }

      const targetIp = candidateIps[i];
      const currentElapsed = Date.now() - startTime;
      const currentRemaining = timeoutMs - currentElapsed;
      if (currentRemaining <= 0) {
        throw new Error("Request timed out");
      }

      // Distribute remaining timeout so an unresponsive candidate does not exhaust the entire budget
      const remainingCandidates = candidateIps.length - i;
      const candidateTimeout = Math.min(
        currentRemaining,
        Math.max(1000, Math.floor(currentRemaining / remainingCandidates))
      );

      try {
        response = await new Promise((resolve, reject) => {
          let settled = false;
          let onAbort = null;

          const cleanup = () => {
            if (onAbort && options.signal) {
              options.signal.removeEventListener("abort", onAbort);
              onAbort = null;
            }
          };

          const isIpV6 = net.isIPv6(targetIp);
          const reqOptions = {
            host: targetIp,
            port,
            path: parsed.pathname + parsed.search,
            method: "GET",
            headers: {
              Host: parsed.host,
              "User-Agent": "PulseMonitor/1.0",
              Accept: "*/*",
              Connection: "close",
            },
            timeout: candidateTimeout,
            family: isIpV6 ? 6 : 4,
          };

          if (isHttps) {
            // Enforce SNI and certificate validation matching the original hostname
            reqOptions.servername = parsed.hostname;
          }

          const req = clientModule.request(reqOptions, (res) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
              statusCode: res.statusCode || 0,
              headers: res.headers,
              stream: res,
              req,
              connectedIp: targetIp,
            });
          });

          if (options.signal) {
            if (options.signal.aborted) {
              settled = true;
              cleanup();
              const abortErr = createAbortError();
              req.destroy(abortErr);
              return reject(abortErr);
            }
            onAbort = () => {
              if (settled) return;
              settled = true;
              cleanup();
              const abortErr = createAbortError();
              req.destroy(abortErr);
              reject(abortErr);
            };
            options.signal.addEventListener("abort", onAbort, { once: true });
          }

          req.on("timeout", () => {
            if (settled) return;
            settled = true;
            cleanup();
            const timeoutErr = new Error(`Connection to ${targetIp} timed out`);
            req.destroy(timeoutErr);
            reject(timeoutErr);
          });

          req.on("error", (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });

          req.end();
        });

        // Connection succeeded, exit candidate loop
        break;
      } catch (err) {
        lastConnectError = err;
        if (options.signal?.aborted || err.name === "AbortError") {
          throw err;
        }
        // Proceed to try next validated candidate IP if available
      }
    }

    if (!response) {
      throw lastConnectError || new Error(`Failed to connect to any resolved address for ${cleanHost}`);
    }

    // Handle redirects manually (RFC 9110: 301, 302, 303, 307, 308).
    // Note: 304 Not Modified is NOT a redirect.
    const isRedirect =
      response.statusCode >= 300 &&
      response.statusCode < 400 &&
      response.statusCode !== 304 &&
      Boolean(response.headers.location);

    if (isRedirect) {
      // Read redirect metadata before closing the response socket immediately
      const locationHeader = response.headers.location;
      closeResponseStream(response);

      redirectsCount++;
      if (redirectsCount > maxRedirects) {
        throw new Error(`Maximum redirect limit of ${maxRedirects} exceeded`);
      }

      // Resolve redirect URL relative to current URL
      const nextUrl = new URL(locationHeader, currentUrl).toString();
      currentUrl = nextUrl;
      continue;
    }

    // Response received - immediately close body/socket so unbounded streams cannot hang open
    closeResponseStream(response);
    const duration = Date.now() - startTime;

    // HTTP Health Classification:
    // - HTTP 200–299 responses are classified as Healthy.
    // - HTTP 300–399 responses where redirect was not followed (e.g. 301 without Location, 304) are classified as Down.
    // - HTTP 4xx and 5xx responses are classified as Down.
    const isHealthy = response.statusCode >= 200 && response.statusCode <= 299;

    return {
      statusCode: response.statusCode,
      status: isHealthy ? "Healthy" : "Down",
      responseTime: duration,
      lastChecked: new Date().toISOString(),
      connectedIp: response.connectedIp,
    };
  }

  throw new Error("Too many redirects");
}
