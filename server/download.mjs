// Downloads a PDF from an address the reader pasted. The server can reach what a website cannot, such
// as other programs on this computer and the router, so only public addresses are allowed.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { HttpError, readBytes } from './http.mjs';

const MAX_HOPS = 8;
const TIMEOUT_MS = 120_000;
const PAGE_LIMIT = 5_000_000;

const PRIVATE_V4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE_V4.addSubnet(address, prefix, 'ipv4');

/** Public IPv6 addresses all start alike; these parts of them can stand for private IPv4 ones. */
const PUBLIC_V6 = new net.BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL_V6 = new net.BlockList();
for (const [address, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]) {
  SPECIAL_V6.addSubnet(address, prefix, 'ipv6');
}

export function isPrivateAddress(address) {
  if (net.isIPv4(address)) return PRIVATE_V4.check(address, 'ipv4');
  return !PUBLIC_V6.check(address, 'ipv6') || SPECIAL_V6.check(address, 'ipv6');
}

const refused = () => new HttpError(400, 'private_address',
  'This address is inside a private network. Download the PDF yourself and open the file.');

/** Resolves a host for the connection itself, so that the checked address is the one connected to. */
const lookupWith = isPrivate => (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) callback(error);
    else if (addresses.some(({ address }) => isPrivate(address))) callback(refused());
    else if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

function parseAddress(text, base) {
  const url = URL.parse(base || /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`, base);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new HttpError(400, 'bad_address', 'This is not a web address.');
  }
  return url;
}

function request(url, isPrivate, signal) {
  // An address written as numbers is connected to without a lookup.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivate(host)) throw refused();
  return new Promise((resolve, reject) => {
    (url.protocol === 'https:' ? https : http).get(url, {
      agent: false,
      lookup: lookupWith(isPrivate),
      signal,
      headers: {
        Accept: 'application/pdf, text/html;q=0.8',
        'Accept-Encoding': 'identity',
        'User-Agent': 'EasyReader (+https://github.com/sreekanthb/easyreader)',
      },
    }, resolve).on('error', reject);
  });
}

/** The PDF a publisher's page names for search engines, as arXiv and most journals do. */
function linkedPdf(html) {
  for (const [tag] of html.matchAll(/<meta\b[^>]{1,2000}>/gi)) {
    if (!/\bname\s*=\s*["']?citation_pdf_url\b/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    if (content) return (content[1] ?? content[2]).replaceAll('&amp;', '&').trim();
  }
  return null;
}

async function follow(start, isPrivate, signal) {
  let url = start;
  let fromPage = false;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const response = await request(url, isPrivate, signal);
    try {
      const { statusCode: status, headers } = response;
      if (status >= 300 && status < 400 && headers.location) {
        url = parseAddress(headers.location, url);
        continue;
      }
      if (status !== 200) {
        throw new HttpError(502, 'download_failed', status === 401 || status === 403
          ? `${url.host} does not let programs download this. Download the PDF yourself and open the file.`
          : `${url.host} answered with HTTP ${status}.`);
      }
      const isPage = /^(?:text\/html|application\/xhtml)/i.test(headers['content-type'] ?? '');
      const bytes = await readBytes(response, isPage ? PAGE_LIMIT : undefined);
      if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return { bytes, url };
      const pdf = isPage && !fromPage && linkedPdf(bytes.toString('utf8'));
      if (!pdf) throw new HttpError(415, 'not_pdf', 'No PDF was found at this address. Try the direct link to the PDF.');
      url = parseAddress(pdf, url);
      fromPage = true;
    } finally {
      response.destroy();
    }
  }
  throw new HttpError(502, 'download_failed', 'This address redirects too often.');
}

/** Resolves to `{bytes, name}`. `isPrivate` tells which addresses must not be connected to. */
export async function downloadPdf(address, { signal, isPrivate = isPrivateAddress }) {
  const start = parseAddress(address);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const { bytes, url } = await follow(start, isPrivate, AbortSignal.any([signal, timeout]));
    const name = url.pathname.split('/').findLast(Boolean) ?? url.hostname;
    return { bytes, name: /\.pdf$/i.test(name) ? name : `${name}.pdf` };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'download_failed', timeout.aborted
      ? 'The download took too long.'
      : `Could not download from ${start.host}.`);
  }
}
