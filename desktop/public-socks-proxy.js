'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { domainToASCII } = require('node:url');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];
const BLOCKED_IPV4_CIDRS = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10
  [0x7f000000, 8], // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0000000, 24], // 192.0.0.0/24
  [0xc0000200, 24], // 192.0.2.0/24
  [0xc0586300, 24], // 192.88.99.0/24 (deprecated 6to4 relay)
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xc6120000, 15], // 198.18.0.0/15 (benchmarking)
  [0xc6336400, 24], // 198.51.100.0/24
  [0xcb007100, 24], // 203.0.113.0/24
  [0xe0000000, 4], // 224.0.0.0/4 (multicast)
  [0xf0000000, 4], // 240.0.0.0/4 (reserved/broadcast)
];
const DNS_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 10000;
const HANDSHAKE_TIMEOUT_MS = 10000;
const MAX_CLIENTS = 128;
const MAX_HANDSHAKE_BUFFER = 4096;
const MAX_EARLY_PAYLOAD = 65536;

function normalizeHostname(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost || rawHost.length > 1024) return null;
  const withoutTrailingDot = rawHost.toLowerCase().replace(/\.$/, '');
  if (!withoutTrailingDot) return null;
  if (net.isIP(withoutTrailingDot)) return withoutTrailingDot;
  const ascii = domainToASCII(withoutTrailingDot);
  if (!ascii || ascii.length > 253) return null;
  try {
    // WHATWG canonicalization also converts legacy numeric IPv4 spellings
    // (for example, 2130706433 or 0x7f000001) to dotted decimal.
    return new URL(`http://${ascii}/`).hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.$/, '');
  } catch (_) {
    return null;
  }
}

function isBlockedHostname(hostname) {
  return !hostname || BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix));
}

function isNonPublicAddress(address) {
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 4) {
    const octets = address.split('.').map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const value = octets.reduce((sum, n) => sum * 256 + n, 0);
    return BLOCKED_IPV4_CIDRS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return ((value & mask) >>> 0) === ((base & mask) >>> 0);
    });
  }

  // Only global-unicast IPv6 is eligible. This also rejects IPv4-mapped and
  // IPv4-compatible IPv6 forms, which can otherwise encode a private IPv4.
  const firstHextet = Number.parseInt(address.split(':')[0] || '0', 16);
  if ((firstHextet & 0xe000) !== 0x2000) return true; // not in 2000::/3
  const parts = address.split(':');
  const secondHextet = Number.parseInt(parts[1] || '0', 16);
  // 2001::/23 contains protocol assignments; 2001:db8::/32 is documentation.
  if (firstHextet === 0x2001 && (secondHextet <= 0x01ff || secondHextet === 0x0db8)) return true;
  // 3fff::/20 is reserved for IPv6 documentation (RFC 9637).
  if (firstHextet === 0x3fff && (secondHextet & 0xf000) === 0) return true;
  // 2002::/16 is deprecated 6to4 and embeds an IPv4 destination.
  return firstHextet === 0x2002;
}

async function resolvePublicAddress(rawHost, lookup = dns.lookup) {
  const hostname = normalizeHostname(rawHost);
  if (!hostname || isBlockedHostname(hostname)) throw new Error('blocked_host');

  const family = net.isIP(hostname);
  if (family) {
    if (isNonPublicAddress(hostname)) throw new Error('private_address');
    return { address: hostname, family };
  }

  let timeout;
  let addresses;
  try {
    addresses = await Promise.race([
      Promise.resolve(lookup(hostname, { all: true, verbatim: true })),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('dns_timeout')), DNS_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) throw new Error('dns_empty');
  const normalized = addresses.map(entry => ({
    address: String(entry && entry.address || ''),
    family: Number(entry && entry.family) || net.isIP(String(entry && entry.address || '')),
  }));
  // Fail closed on mixed public/private DNS answers; never let Chromium choose
  // one answer independently of this check.
  if (normalized.some(entry => !entry.family || isNonPublicAddress(entry.address))) {
    throw new Error('private_address');
  }
  return normalized[0];
}

function socksReply(code) {
  return Buffer.from([0x05, code, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
}

/**
 * Start a loopback-only SOCKS5 CONNECT proxy for one isolated Electron session.
 * Hostnames are resolved here, checked, then connected by IP so a later DNS
 * answer cannot change the destination after validation.
 */
function createPublicSocksProxy({ lookup = dns.lookup, connect = net.connect } = {}) {
  return new Promise((resolve, reject) => {
    const clients = new Set();
    const upstreams = new Set();
    let closed = false;
    const server = net.createServer(client => {
      if (closed || clients.size >= MAX_CLIENTS) {
        client.destroy();
        return;
      }
      clients.add(client);
      client.on('close', () => clients.delete(client));
      client.on('error', () => {});
      client.setNoDelay(true);

      let buffer = Buffer.alloc(0);
      let pendingPayload = Buffer.alloc(0);
      let stage = 'greeting';
      let connecting = false;
      let tunnelEstablished = false;
      let upstream = null;
      const handshakeTimer = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);

      const fail = (code = 0x02) => {
        clearTimeout(handshakeTimer);
        stage = 'failed';
        if (upstream && !upstream.destroyed) upstream.destroy();
        if (!client.destroyed) client.end(socksReply(code));
      };
      const onClientClose = () => {
        clearTimeout(handshakeTimer);
        if (upstream && !upstream.destroyed) upstream.destroy();
      };
      client.once('close', onClientClose);

      async function connectTo(host, port) {
        if (connecting) return;
        connecting = true;
        client.pause();
        let target;
        try {
          target = await resolvePublicAddress(host, lookup);
        } catch (_) {
          fail(0x02);
          return;
        }
        if (closed || client.destroyed) return;

        try {
          // The socket is opened to the already checked numeric address, never
          // to the original hostname (which would perform a second DNS lookup).
          upstream = connect({ host: target.address, family: target.family, port });
          upstreams.add(upstream);
          upstream.once('close', () => upstreams.delete(upstream));
          upstream.on('error', () => {
            if (client.destroyed) return;
            if (tunnelEstablished) client.destroy();
            else fail(0x05);
          });
          if (typeof upstream.setTimeout === 'function') upstream.setTimeout(CONNECT_TIMEOUT_MS, () => fail(0x04));
          upstream.once('connect', () => {
            if (client.destroyed || closed) {
              upstream.destroy();
              return;
            }
            clearTimeout(handshakeTimer);
            if (typeof upstream.setTimeout === 'function') upstream.setTimeout(0);
            tunnelEstablished = true;
            stage = 'tunnel';
            client.write(socksReply(0x00));
            if (pendingPayload.length) upstream.write(pendingPayload);
            client.off('data', onClientData);
            client.pipe(upstream);
            upstream.pipe(client);
            client.resume();
          });
        } catch (_) {
          fail(0x05);
        }
      }

      function consume() {
        while (!client.destroyed && !connecting) {
          if (stage === 'greeting') {
            if (buffer.length < 2) return;
            const version = buffer[0];
            const methodCount = buffer[1];
            if (buffer.length < 2 + methodCount) return;
            const methods = buffer.subarray(2, 2 + methodCount);
            buffer = buffer.subarray(2 + methodCount);
            if (version !== 0x05 || !methods.includes(0x00)) {
              client.end(Buffer.from([0x05, 0xff]));
              return;
            }
            client.write(Buffer.from([0x05, 0x00]));
            stage = 'request';
            continue;
          }

          if (buffer.length < 4) return;
          const version = buffer[0];
          const command = buffer[1];
          const reserved = buffer[2];
          const addressType = buffer[3];
          if (version !== 0x05 || reserved !== 0x00) {
            client.destroy();
            return;
          }
          if (command !== 0x01) {
            fail(0x07);
            return;
          }

          let host;
          let addressLength;
          let addressOffset = 4;
          if (addressType === 0x01) addressLength = 4;
          else if (addressType === 0x04) addressLength = 16;
          else if (addressType === 0x03) {
            if (buffer.length < 5) return;
            addressLength = buffer[4];
            addressOffset = 5;
          } else {
            fail(0x08);
            return;
          }
          const requestLength = addressOffset + addressLength + 2;
          if (buffer.length < requestLength) return;
          const address = buffer.subarray(addressOffset, addressOffset + addressLength);
          if (addressType === 0x01) host = Array.from(address).join('.');
          else if (addressType === 0x04) {
            const words = [];
            for (let i = 0; i < 16; i += 2) words.push(address.readUInt16BE(i).toString(16));
            host = words.join(':');
          } else host = address.toString('utf8');
          const port = buffer.readUInt16BE(addressOffset + addressLength);
          pendingPayload = buffer.subarray(requestLength);
          buffer = Buffer.alloc(0);
          stage = 'connecting';
          void connectTo(host, port);
          return;
        }
      }

      function onClientData(chunk) {
        if (stage === 'tunnel' || stage === 'failed') return;
        if (connecting) {
          if (pendingPayload.length + chunk.length > MAX_EARLY_PAYLOAD) {
            client.destroy();
            return;
          }
          pendingPayload = Buffer.concat([pendingPayload, chunk]);
          return;
        }
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_HANDSHAKE_BUFFER) {
          client.destroy();
          return;
        }
        consume();
      }
      client.on('data', onClientData);
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('proxy_bind_failed'));
        return;
      }
      resolve({
        port: address.port,
        close() {
          if (closed) return;
          closed = true;
          for (const client of clients) client.destroy();
          for (const upstream of upstreams) upstream.destroy();
          server.close();
        },
      });
    });
  });
}

module.exports = {
  normalizeHostname,
  isNonPublicAddress,
  resolvePublicAddress,
  createPublicSocksProxy,
};
