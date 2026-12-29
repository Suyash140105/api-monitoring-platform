import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  isForbiddenHostname,
  isPrivateOrReservedIP,
  isPrivateOrReservedIPv4,
  isPrivateOrReservedIPv6,
  parseIPv4,
  parseIPv6,
  safeHttpRequest,
  validateMonitorUrl,
} from "../../ssrfProtection.js";

function createMockClientModule(responseHandlers) {
  let callIndex = 0;
  const recordedOptions = [];
  const clientModule = {
    recordedOptions,
    request: (options, callback) => {
      recordedOptions.push(options);
      const emitter = new EventEmitter();
      emitter.destroy = (err) => {
        emitter.emit("error", err || new Error("Destroyed"));
      };
      emitter.end = () => {
        process.nextTick(() => {
          const handler = Array.isArray(responseHandlers)
            ? responseHandlers[callIndex++]
            : responseHandlers;

          if (handler instanceof Error) {
            emitter.emit("error", handler);
            return;
          }
          if (handler?.error) {
            emitter.emit("error", handler.error);
            return;
          }
          if (handler?.hang) {
            return;
          }

          const resStream = new Readable({
            read() {
              this.push(null);
            },
          });
          resStream.statusCode = handler?.statusCode ?? 200;
          resStream.headers = handler?.headers ?? {};
          callback(resStream);
        });
      };
      return emitter;
    },
  };
  return clientModule;
}

describe("ssrfProtection", () => {
  describe("IPv4 / IPv6 parsing and classification", () => {
    it("parses IPv4 (including strict octal), rejects invalid octal, and blocks reserved ranges", () => {
      expect(parseIPv4("93.184.216.34")).toEqual([93, 184, 216, 34]);
      expect(parseIPv4("0177.0.0.1")).toEqual([127, 0, 0, 1]);
      expect(parseIPv4("08.0.0.1")).toBeNull();
      expect(parseIPv4("93.08.216.34")).toBeNull();
      expect(parseIPv4("127.09.0.1")).toBeNull();
      expect(parseIPv4("999.0.0.1")).toBeNull();
      expect(parseIPv4("1.2.3")).toBeNull();

      const blockedIps = [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "127.0.0.1",
        "127.255.255.254",
        "169.254.169.254",
        "172.16.0.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.1.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "2130706433", // dword 127.0.0.1
        "2852039166", // dword 169.254.169.254
      ];
      for (const ip of blockedIps) {
        expect(isPrivateOrReservedIP(ip).blocked, `Expected ${ip} blocked`).toBe(true);
      }

      expect(isPrivateOrReservedIP("93.184.216.34").blocked).toBe(false);
      expect(isPrivateOrReservedIP("8.8.8.8").blocked).toBe(false);
      expect(isPrivateOrReservedIPv4([1, 2, 3]).blocked).toBe(true);
    });

    it("parses IPv6 and blocks loopback, ULA, link-local, multicast, mapped private IPv4, 6to4, and NAT64", () => {
      expect(parseIPv6("::1")).toHaveLength(8);
      expect(parseIPv6("bad::ipv6::1")).toBeNull();
      expect(isPrivateOrReservedIPv6([]).blocked).toBe(true);

      const blockedV6 = [
        "::",
        "::1",
        "fe80::1",
        "fc00::1",
        "fd12:3456:789a::1",
        "ff02::1",
        "100::1",
        "2001:db8::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:192.168.1.1",
        "::ffff:169.254.169.254",
        "64:ff9b::127.0.0.1",
        "2002:7f00:0001::1",
      ];
      for (const ip of blockedV6) {
        expect(isPrivateOrReservedIP(ip).blocked, `Expected ${ip} blocked`).toBe(true);
      }

      expect(isPrivateOrReservedIP("2606:2800:220:1:248:1893:25c8:1946").blocked).toBe(false);
      expect(isPrivateOrReservedIP("::ffff:93.184.216.34").blocked).toBe(false);
    });

    it("blocks forbidden hostnames, suffixes, invalid octal, and obfuscated IPv4 formats", () => {
      expect(isForbiddenHostname("localhost").blocked).toBe(true);
      expect(isForbiddenHostname("api.internal").blocked).toBe(true);
      expect(isForbiddenHostname("metadata.google.internal").blocked).toBe(true);
      expect(isForbiddenHostname("instance-data").blocked).toBe(true);
      expect(isForbiddenHostname("0x7f000001").blocked).toBe(true);
      expect(isForbiddenHostname("0x7f.0.0.1").blocked).toBe(true);
      expect(isForbiddenHostname("127.1").blocked).toBe(true);
      expect(isForbiddenHostname("127.0.1").blocked).toBe(true);
      expect(isForbiddenHostname("017700000001").blocked).toBe(true);
      expect(isForbiddenHostname("2130706433").blocked).toBe(true);
      expect(isForbiddenHostname("0177.0.0.1").blocked).toBe(true);
      expect(isForbiddenHostname("08.0.0.1").blocked).toBe(true);
      expect(isForbiddenHostname("93.08.216.34").blocked).toBe(true);
      expect(isForbiddenHostname("").blocked).toBe(true);
      expect(isForbiddenHostname("api.example.com").blocked).toBe(false);
      expect(isForbiddenHostname("0xdeadbeef.example.com").blocked).toBe(false);
      expect(isForbiddenHostname("93.184.216.34").blocked).toBe(false);
    });
  });

  describe("validateMonitorUrl (mocked DNS)", () => {
    it("accepts valid public URLs whose DNS resolves exclusively to public IPs", async () => {
      const lookupSpy = vi
        .spyOn(dns, "lookup")
        .mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

      const res = await validateMonitorUrl("https://api.example.com/status?v=1");
      expect(res.isValid).toBe(true);
      expect(lookupSpy).toHaveBeenCalledWith("api.example.com", { all: true, verbatim: true });
    });

    it("rejects DNS resolving to private IPs (including mixed public + private records)", async () => {
      vi.spyOn(dns, "lookup").mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]);

      const res = await validateMonitorUrl("http://rebind.example.com");
      expect(res.isValid).toBe(false);
      expect(res.error).toContain("private or reserved IP");
    });

    it("rejects unresolvable domains, bad protocols, credentials, and reserved targets", async () => {
      expect((await validateMonitorUrl("")).isValid).toBe(false);
      expect((await validateMonitorUrl("http://127.0.0.1:3000")).isValid).toBe(false);
      expect((await validateMonitorUrl("http://169.254.169.254/latest/meta-data/")).isValid).toBe(false);
      expect((await validateMonitorUrl("http://[::1]/")).isValid).toBe(false);
      expect((await validateMonitorUrl("http://user:pass@example.com")).isValid).toBe(false);
      expect((await validateMonitorUrl("ftp://example.com")).isValid).toBe(false);
      expect((await validateMonitorUrl(`https://example.com/${"a".repeat(2040)}`)).isValid).toBe(false);

      const err = new Error("getaddrinfo ENOTFOUND nope.example");
      err.code = "ENOTFOUND";
      vi.spyOn(dns, "lookup").mockRejectedValue(err);
      const res = await validateMonitorUrl("https://nope.example");
      expect(res.isValid).toBe(false);
      expect(res.error).toContain("ENOTFOUND");
    });
  });

  describe("safeHttpRequest (mocked DNS + HTTP client)", () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    it("connects directly to validated IP while preserving Host header and TLS SNI", async () => {
      const client = createMockClientModule({ statusCode: 200 });
      const res = await safeHttpRequest("https://api.example.com/health", {
        dnsLookupFn: publicDns,
        clientModule: client,
      });

      expect(res.status).toBe("Healthy");
      expect(res.statusCode).toBe(200);
      expect(res.connectedIp).toBe("93.184.216.34");
      expect(client.recordedOptions[0].host).toBe("93.184.216.34");
      expect(client.recordedOptions[0].headers.Host).toBe("api.example.com");
      expect(client.recordedOptions[0].servername).toBe("api.example.com");
    });

    it("classifies 2xx Healthy and 301-without-Location, 304, 4xx, 5xx as Down", async () => {
      for (const statusCode of [200, 201, 204, 299]) {
        const res = await safeHttpRequest("https://api.example.com", {
          dnsLookupFn: publicDns,
          clientModule: createMockClientModule({ statusCode }),
        });
        expect(res.status, `status ${statusCode}`).toBe("Healthy");
      }

      for (const statusCode of [301, 304, 400, 404, 500, 503]) {
        const res = await safeHttpRequest("https://api.example.com", {
          dnsLookupFn: publicDns,
          clientModule: createMockClientModule({ statusCode }),
        });
        expect(res.status, `status ${statusCode}`).toBe("Down");
        expect(res.statusCode).toBe(statusCode);
      }
    });

    it("blocks redirects targeting loopback or cloud metadata and enforces maxRedirects", async () => {
      const redirectToLoopback = createMockClientModule({
        statusCode: 302,
        headers: { location: "http://127.0.0.1:5432/secret" },
      });
      await expect(
        safeHttpRequest("https://api.example.com/r", {
          dnsLookupFn: publicDns,
          clientModule: redirectToLoopback,
        })
      ).rejects.toThrow(/Forbidden|Loopback/i);

      const redirectToMetadata = createMockClientModule({
        statusCode: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
      await expect(
        safeHttpRequest("https://api.example.com/m", {
          dnsLookupFn: publicDns,
          clientModule: redirectToMetadata,
        })
      ).rejects.toThrow(/Forbidden|Link-Local|metadata/i);

      const redirectLoop = createMockClientModule([
        { statusCode: 302, headers: { location: "https://api.example.com/2" } },
        { statusCode: 302, headers: { location: "https://api.example.com/3" } },
      ]);
      await expect(
        safeHttpRequest("https://api.example.com/1", {
          dnsLookupFn: publicDns,
          clientModule: redirectLoop,
          maxRedirects: 1,
        })
      ).rejects.toThrow(/Maximum redirect limit/);
    });

    it("destroys response stream and request socket after headers on both redirects and final responses", async () => {
      const destroyedStreams = [];
      const destroyedReqs = [];
      let call = 0;

      const client = {
        request: (_opts, cb) => {
          const reqEmitter = new EventEmitter();
          reqEmitter.destroyed = false;
          reqEmitter.destroy = vi.fn(() => {
            reqEmitter.destroyed = true;
            destroyedReqs.push(reqEmitter);
          });
          reqEmitter.end = () => {
            process.nextTick(() => {
              const stream = new Readable({ read() {} }); // never ends on its own
              const origDestroy = stream.destroy.bind(stream);
              stream.destroy = vi.fn((err) => {
                destroyedStreams.push(stream);
                return origDestroy(err);
              });
              if (call++ === 0) {
                stream.statusCode = 302;
                stream.headers = { location: "https://api.example.com/final" };
              } else {
                stream.statusCode = 200;
                stream.headers = {};
              }
              cb(stream);
            });
          };
          return reqEmitter;
        },
      };

      const res = await safeHttpRequest("https://api.example.com/start", {
        dnsLookupFn: publicDns,
        clientModule: client,
      });

      expect(res.status).toBe("Healthy");
      expect(res.statusCode).toBe(200);
      expect(destroyedStreams).toHaveLength(2);
      expect(destroyedReqs).toHaveLength(2);
    });

    it("falls back from failing IPv4 candidate to secondary validated IPv6 candidate", async () => {
      const dualStackDns = async () => [
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ];
      const connRefused = new Error("connect ECONNREFUSED");
      connRefused.code = "ECONNREFUSED";
      const client = createMockClientModule([
        connRefused,
        { statusCode: 200 },
      ]);

      const res = await safeHttpRequest("https://api.example.com", {
        dnsLookupFn: dualStackDns,
        clientModule: client,
      });
      expect(res.status).toBe("Healthy");
      // Prefers IPv4 first, then falls back to IPv6
      expect(client.recordedOptions[0].host).toBe("93.184.216.34");
      expect(client.recordedOptions[1].host).toBe("2606:2800:220:1:248:1893:25c8:1946");
      expect(res.connectedIp).toBe("2606:2800:220:1:248:1893:25c8:1946");
    });

    it("rejects immediately when AbortSignal is already aborted or aborts mid-flight", async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        safeHttpRequest("https://api.example.com", {
          dnsLookupFn: publicDns,
          signal: preAborted.signal,
        })
      ).rejects.toMatchObject({ name: "AbortError" });

      const midFlight = new AbortController();
      const client = createMockClientModule({ hang: true });
      const promise = safeHttpRequest("https://api.example.com", {
        dnsLookupFn: publicDns,
        clientModule: client,
        signal: midFlight.signal,
      });
      setTimeout(() => midFlight.abort(), 15);
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    });
  });
});
