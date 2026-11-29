/**
 * SSRF guard for direct fetches.
 *
 * Fetched pages are untrusted and can contain instructions that steer the model
 * into requesting internal addresses (cloud metadata at 169.254.169.254, router
 * admin pages, localhost services). By default such targets are refused.
 * Set "fetch": { "allowPrivateNetwork": true } in web-access.json to allow them
 * (e.g. to read docs served from localhost during development).
 *
 * Two layers: assertPublicUrl() checks the URL (and its DNS answers) before
 * every hop, and pinnedLookup() re-checks the address the socket actually
 * connects to, so a DNS-rebinding answer cannot slip through in between.
 *
 * Two tiers: truly internal targets (loopback, RFC 1918, CGNAT, link-local,
 * localhost names) throw BlockedUrlError and must never be fetched or
 * forwarded to a provider. Reserved/bogon targets (0.0.0.0, benchmarking,
 * multicast...) throw BogusDnsError: direct fetch is refused but the caller
 * may fall back to a provider, which resolves from its own network.
 */

const dns = require("dns").promises;
const net = require("net");

class BlockedUrlError extends Error {}

/**
 * DNS resolves only to reserved/bogon addresses (0.0.0.0, benchmarking,
 * multicast...). Direct fetch is impossible, but unlike truly internal
 * targets this is safe to forward to a provider (Tavily/Exa resolve from
 * their own network), so callers treat it as a fetch failure, not a block.
 */
class BogusDnsError extends BlockedUrlError {}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

function inV4(ip, cidr) {
  const [base, bits] = cidr.split("/");
  const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/**
 * Expand a textual IPv6 address to its eight 16-bit groups, or null if it
 * cannot be parsed. Handles "::" compression and an embedded IPv4 last group
 * ("a.b.c.d" → two hex groups), so "::ffff:1.2.3.4" and "::ffff:0102:0304"
 * normalize identically.
 */
function expandV6(addr) {
  let s = String(addr).toLowerCase().replace(/^\[|\]$/g, "");
  if (s === "") return null;
  const lastColon = s.lastIndexOf(":");
  const v4 = s.slice(lastColon + 1);
  if (v4.includes(".")) {
    const o = v4.split(".");
    if (o.length !== 4 || o.some((x) => !/^\d+$/.test(x) || +x > 255)) return null;
    s = s.slice(0, lastColon + 1) + ((+o[0] << 8) | +o[1]).toString(16) + ":" + ((+o[2] << 8) | +o[3]).toString(16);
  }
  let groups;
  if (s.includes("::")) {
    const [a, b] = s.split("::");
    const l = a ? a.split(":") : [];
    const r = b ? b.split(":") : [];
    if (l.length + r.length > 8) return null;
    groups = [...l, ...Array(8 - l.length - r.length).fill("0"), ...r];
  } else {
    groups = s.split(":");
  }
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  if (nums.some((n) => Number.isNaN(n) || n > 0xffff)) return null;
  return nums;
}

/**
 * If the address embeds an IPv4 address in its last 32 bits — the IPv4-mapped
 * range (::ffff:0:0/96) or the deprecated IPv4-compatible range (0:0:0:0:0:0/96),
 * in either dotted ("::ffff:1.2.3.4") or hex ("::ffff:0102:0304") form —
 * return that IPv4, else null.
 */
function v6MappedV4(addr) {
  const g = expandV6(addr);
  if (!g) return null;
  if (g[0] !== 0 || g[1] !== 0 || g[2] !== 0 || g[3] !== 0 || g[4] !== 0) return null;
  if (g[5] !== 0xffff && g[5] !== 0) return null;
  return `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
}

const PRIVATE_V4 = [
  "0.0.0.0/8", // "this" network
  "10.0.0.0/8", // private
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved + broadcast
];

// Subset of PRIVATE_V4 that could be *our* network: never fetch directly and
// never forward to a provider. The rest (0/8, 192.0.0/24, benchmarking,
// multicast, reserved) is merely unroutable: direct fetch is refused but a
// provider fallback is allowed.
const INTERNAL_V4 = ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"];

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return PRIVATE_V4.some((c) => inV4(ip, c));
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
    if (v === "::" || v === "::1") return true;
    const m4 = v6MappedV4(v);
    if (m4) return isPrivateIp(m4);
    const first = (expandV6(v) || [0])[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return false;
}

/** Truly internal addresses: loopback, RFC 1918, CGNAT, link-local, ULA. */
function isInternalIp(ip) {
  if (net.isIPv4(ip)) return INTERNAL_V4.some((c) => inV4(ip, c));
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
    if (v === "::" || v === "::1") return true;
    const m4 = v6MappedV4(v);
    if (m4) return isInternalIp(m4);
    const first = (expandV6(v) || [0])[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false; // ff00::/8 multicast is bogon, not internal
  }
  return false;
}

/**
 * Throws BlockedUrlError if the URL is not http(s) or points at an internal
 * address (directly or via DNS). Throws BogusDnsError when it resolves only
 * to reserved/bogon addresses (direct fetch impossible, provider fallback OK).
 * Passes when at least one public record exists; the connect-time filter then
 * picks a public address.
 */
async function assertPublicUrl(rawUrl, { allowPrivate = false } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new BlockedUrlError(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new BlockedUrlError(`Only http(s) URLs are allowed (got ${u.protocol})`);
  }
  if (allowPrivate) return u;

  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const why = `refusing to fetch internal address ${host} (set fetch.allowPrivateNetwork to allow)`;

  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new BlockedUrlError(why);
  }
  if (net.isIP(host)) {
    if (isInternalIp(host)) throw new BlockedUrlError(why);
    if (isPrivateIp(host)) throw new BogusDnsError(`${why} — it is a reserved address (${host})`);
    return u;
  }

  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for ${host}: ${err.code || err.message}`);
  }
  if (addrs.some((a) => !isPrivateIp(a.address))) return u;
  const priv = addrs.find((a) => isInternalIp(a.address));
  if (priv) throw new BlockedUrlError(`${why} — it resolves to a private IP (${priv.address})`);
  throw new BogusDnsError(`${why} — it resolves only to reserved addresses (${addrs.map((a) => a.address).join(", ")})`);
}

/**
 * A socket `lookup` function that only ever connects to public addresses.
 * Used by the pinned transport: non-public records are filtered out and the
 * socket connects to a surviving address, which closes the DNS-rebinding
 * window between assertPublicUrl() and the actual connection. Throws when no
 * public record exists (possible rebinding: assertPublicUrl saw one before).
 */
function pinnedLookup(allowPrivate) {
  const dnsCb = require("dns");
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const opts = typeof options === "number" ? { family: options } : options || {};
    dnsCb.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return callback(err);
      if (!allowPrivate) {
        const pubs = addrs.filter((a) => !isPrivateIp(a.address));
        if (!pubs.length) {
          return callback(
            new BlockedUrlError(
              `refusing to fetch internal address ${hostname} — no public DNS record (got: ${addrs.map((a) => a.address).join(", ")})`
            )
          );
        }
        addrs = pubs;
      }
      if (opts.all) callback(null, addrs);
      else callback(null, addrs[0].address, addrs[0].family);
    });
  };
}

module.exports = { assertPublicUrl, isPrivateIp, isInternalIp, pinnedLookup, BlockedUrlError, BogusDnsError };
