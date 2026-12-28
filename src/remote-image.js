import https from 'node:https';
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { WorkflowError } from './core.js';

export const MAX_IMAGE_BYTES = 20000000;
const TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;

// An article must not be able to make this machine fetch from itself or its private network.
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(net, bits, 'ipv6');
export const isPrivateAddress = address => blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

// Checking inside the connection's own lookup means the checked address is the one connected to.
function publicLookup(host, options, callback) {
  dns.lookup(host, options, (error, address, family) => {
    if (error) return callback(error);
    const all = Array.isArray(address) ? address.map(a => a.address) : [address];
    if (all.some(isPrivateAddress)) return callback(new Error('it points to a private network address'));
    callback(null, address, family);
  });
}

function requestOnce(url, signal, get) {
  return new Promise((done, reject) => {
    const headers = { accept: 'image/png,image/jpeg,image/gif,image/webp', 'user-agent': 'medium-mcp (+https://github.com/Vansh-Baghel/medium-mcp)' };
    const request = get(url, { headers, signal, lookup: publicLookup }, response => {
      const { statusCode: status, headers: { location } } = response;
      if (status >= 300 && status < 400 && location) { response.destroy(); return done({ location }); }
      if (status !== 200) { response.destroy(); return reject(new Error(`the server answered ${status}`)); }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) { reject(new Error('it is larger than 20 MB')); response.destroy(); } else chunks.push(chunk);
      });
      response.on('end', () => done({ bytes: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

export async function downloadImage(source, { get = https.get, timeout = TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeout);
  try {
    let url = new URL(source);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.protocol !== 'https:') throw new Error('only https:// image links are supported');
      const host = url.hostname.replace(/^\[|\]$/g, '');
      // Node skips the lookup for literal IP addresses, so check those here.
      if (isIP(host) && isPrivateAddress(host)) throw new Error('it points to a private network address');
      const result = await requestOnce(url, signal, get);
      if (result.bytes) return result.bytes;
      url = new URL(result.location, url);
    }
    throw new Error('it redirects too many times');
  } catch (error) {
    const reason = signal.aborted ? 'the download timed out' : error.message;
    throw new WorkflowError('IMAGE_DOWNLOAD_FAILED', `Could not download the image ${source.slice(0, 200)}: ${reason}.`, 'Check the link, or save the image next to the article and use its local path.');
  }
}
