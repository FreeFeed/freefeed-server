import { promises as fs, createWriteStream } from 'fs';
import { promises as dns } from 'dns';
import net from 'net';
import crypto from 'crypto';
import path from 'path';
import { URL } from 'url';
import { pipeline, finished } from 'stream/promises';

import createDebug from 'debug';
import meter from 'stream-meter';
import { MediaType } from 'media-type';
import config from 'config';

import { Address } from './ipv6';

const debug = createDebug('freefeed:downloadURL');
const sizeLimits = config.attachments.fileSizeLimitByType;

const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

export function isPrivateIP(ip: string): boolean {
  try {
    return new Address(ip.split('%')[0]).isPrivate();
  } catch {
    return true;
  }
}

async function assertPublicHost(parsedURL: URL): Promise<void> {
  if (config.downloadURL.allowPrivateIPs) {
    return;
  }

  const hostname = parsedURL.hostname.replace(/^\[|\]$/g, '');

  if (net.isIP(hostname) !== 0) {
    if (isPrivateIP(hostname)) {
      throw new Error(`Private IP address is not allowed: ${hostname}`);
    }

    return;
  }

  const addresses = await dns.lookup(hostname, { all: true });

  if (addresses.length === 0 || addresses.some((a) => isPrivateIP(a.address))) {
    throw new Error(`Host resolves to a private IP address: ${hostname}`);
  }
}

async function fetchWithRedirects(
  currentURL: URL,
  redirectsLeft = MAX_REDIRECTS,
): Promise<Response> {
  if (currentURL.protocol !== 'http:' && currentURL.protocol !== 'https:') {
    throw new Error(`Unsupported redirect protocol: ${currentURL.protocol}`);
  }

  await assertPublicHost(currentURL);

  const response = await fetch(currentURL.href, {
    redirect: 'manual',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    await response.body?.cancel();

    if (redirectsLeft <= 0) {
      throw new Error('Too many redirects');
    }

    if (!location) {
      throw new Error(`Redirect response (${response.status}) without Location header`);
    }

    return fetchWithRedirects(new URL(location, currentURL), redirectsLeft - 1);
  }

  return response;
}

export async function downloadURL(
  url: string,
  sizeLimit = sizeLimits['image'] ?? sizeLimits['default'],
) {
  const parsedURL = new URL(url);

  if (parsedURL.protocol !== 'http:' && parsedURL.protocol !== 'https:') {
    throw new Error('Unsupported URL protocol');
  }

  const parsedPath = path.parse(parsedURL.pathname);
  const originalFileName = parsedPath.base !== '' ? decodeURIComponent(parsedPath.base) : 'file';

  const bytes = crypto.randomBytes(4).readUInt32LE(0);
  const filePath = `/tmp/pepyatka${bytes}tmp${parsedPath.ext}`;

  let response: Response;

  try {
    response = await fetchWithRedirects(parsedURL);
  } catch (e) {
    debug('downloadURL failed for %s: %s', url, (e as Error).message);
    throw new Error('Unable to download file');
  }

  if (response.status !== 200) {
    await response.body?.cancel();
    debug('downloadURL HTTP error for %s: %d %s', url, response.status, response.statusText);
    throw new Error('Unable to download file');
  }

  if (!response.body) {
    debug('downloadURL empty body for %s', url);
    throw new Error('Unable to download file');
  }

  const mType = MediaType.parse(response.headers.get('content-type') || '');

  // if (mType.type !== 'image') {
  //   throw new Error(`Unsupported content type: '${mType.asString() || '-'}'`);
  // }

  if (response.headers.has('content-length')) {
    const contentLength = parseInt(response.headers.get('content-length') ?? '');

    if (!isNaN(contentLength) && contentLength > sizeLimit) {
      await response.body.cancel();
      throw new Error(`File is too large (${contentLength} bytes, max. ${sizeLimit})`);
    }
  }

  try {
    const inStream = response.body;
    const outStream = createWriteStream(filePath, { flags: 'w' });
    await pipeline(inStream, meter(sizeLimit), outStream);
    await finished(outStream); // wait for the file to be written and closed

    const stats = await fs.stat(filePath);

    return {
      name: originalFileName,
      size: stats.size,
      type: mType?.toString() || 'application/octet-stream',
      path: filePath,
      unlink() {
        return fs.unlink(this.path);
      },
    };
  } catch (e) {
    await fs.unlink(filePath).catch(() => null);

    if ((e as Error).message.includes('Stream exceeded specified max')) {
      throw new Error(`File is too large (max. ${sizeLimit})`);
    }

    debug('downloadURL stream error for %s: %s', url, (e as Error).message);
    throw new Error('Unable to download file');
  }
}
