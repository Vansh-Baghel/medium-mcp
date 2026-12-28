import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temp = await mkdtemp(join(tmpdir(), 'medium-mcp-remote-'));
process.env.MEDIUM_PUBLISHER_STATE = join(temp, 'state');
after(() => rm(temp, { recursive: true, force: true }));
const { prepare, loadPackage } = await import('../src/prepare.js');
const { downloadImage, isPrivateAddress, MAX_IMAGE_BYTES } = await import('../src/remote-image.js');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64');

// Stands in for https.get: replies maps a URL to { status, location, body }.
const fakeGet = (replies, seen = []) => (url, options, onResponse) => {
  seen.push(url.href);
  const { status = 200, location, body = png } = replies[url.href];
  const response = Object.assign(new PassThrough(), { statusCode: status, headers: location ? { location } : {} });
  queueMicrotask(() => { onResponse(response); response.end(body); });
  return new EventEmitter();
};
const failsWith = pattern => error => error.code === 'IMAGE_DOWNLOAD_FAILED' && pattern.test(error.message);

test('web images are frozen in the package with alt text and a type taken from their content', async () => {
  const link = 'https://example.com/photo?id=1&name=a%20b';
  await writeFile(join(temp, 'web.md'), `Intro.\n\n![Login flow](${link})\n\nEnd.`);
  const asked = [];
  const { package_id: id } = await prepare({ title: 'Web image', markdown_path: join(temp, 'web.md') }, { download: async url => { asked.push(url); return png; } });
  const pkg = await loadPackage(id);
  assert.deepEqual(asked, [link]);
  assert.equal(pkg.images[0].alt, 'Login flow'); assert.equal(pkg.images[0].mime, 'image/png');
  assert.match(pkg.images[0].file, /\.png$/);
  assert.equal((await readFile(pkg.images[0].file)).equals(png), true);
});
test('a web link that returns something other than an image is rejected', async () => {
  await writeFile(join(temp, 'page.md'), '![A](https://example.com/a.png)');
  await assert.rejects(prepare({ title: 'Page', markdown_path: join(temp, 'page.md') }, { download: async () => Buffer.from('<html>') }), { code: 'INVALID_ARTICLE' });
});
test('downloads follow https redirects', async () => {
  const seen = [];
  const get = fakeGet({ 'https://example.com/a': { status: 302, location: '/b' }, 'https://example.com/b': {} }, seen);
  assert.equal((await downloadImage('https://example.com/a', { get })).equals(png), true);
  assert.deepEqual(seen, ['https://example.com/a', 'https://example.com/b']);
});
test('downloads refuse http, private addresses, errors, oversized files and redirect loops', async () => {
  const url = 'https://example.com/a';
  await assert.rejects(downloadImage('http://example.com/a', { get: fakeGet({}) }), failsWith(/only https/));
  for (const host of ['127.0.0.1', '192.168.1.1', '[::1]', '[::ffff:127.0.0.1]']) await assert.rejects(downloadImage(`https://${host}/a`, { get: fakeGet({}) }), failsWith(/private network/), host);
  await assert.rejects(downloadImage(url, { get: fakeGet({ [url]: { status: 302, location: 'https://169.254.169.254/x' } }) }), failsWith(/private network/));
  await assert.rejects(downloadImage(url, { get: fakeGet({ [url]: { status: 302, location: 'http://example.com/a' } }) }), failsWith(/only https/));
  await assert.rejects(downloadImage(url, { get: fakeGet({ [url]: { status: 302, location: url } }) }), failsWith(/too many times/));
  await assert.rejects(downloadImage(url, { get: fakeGet({ [url]: { status: 404 } }) }), failsWith(/answered 404/));
  await assert.rejects(downloadImage(url, { get: fakeGet({ [url]: { body: Buffer.alloc(MAX_IMAGE_BYTES + 1) } }) }), failsWith(/larger than 20 MB/));
});
test('a hostname that resolves to this machine is refused', async () => {
  await assert.rejects(downloadImage('https://localhost/a.png'), failsWith(/private network/));
});
test('private and public addresses are told apart', () => {
  for (const a of ['10.1.2.3', '172.20.0.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateAddress(a), false, a);
});
