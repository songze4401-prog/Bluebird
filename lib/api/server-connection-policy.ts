import { Platform } from 'react-native';

declare const __DEV__: boolean;

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;

  const [first, second] = octets;
  return first === 10 || first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function isLocalDevelopmentHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') ||
    hostname === '::1' || /^(fc|fd)[0-9a-f]{2}:/i.test(hostname)
  ) {
    return true;
  }
  return isPrivateIpv4(hostname);
}

/** HTTPS is always permitted; Android HTTP is limited to development builds and local/private hosts. */
export function isHttpServerAllowedForBuild(
  baseUrl: string,
  platform: string,
  developmentBuild: boolean
): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return false;
  }

  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  if (platform !== 'android') return true;
  return developmentBuild && isLocalDevelopmentHost(url.hostname);
}

/** Runtime policy used by every Android API path and by the connection settings bridge. */
export function canUseCleartextServerInCurrentBuild(baseUrl: string): boolean {
  const developmentBuild = typeof __DEV__ !== 'undefined' && __DEV__;
  return isHttpServerAllowedForBuild(baseUrl, Platform.OS, developmentBuild);
}
