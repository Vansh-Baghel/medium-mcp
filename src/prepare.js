import MarkdownIt from 'markdown-it';
import { parseHTML } from 'linkedom';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { digest, prose, codeText, folder, writeJson, readJson, WorkflowError } from './core.js';
import { downloadImage, MAX_IMAGE_BYTES } from './remote-image.js';

const fail = message => { throw new WorkflowError('INVALID_ARTICLE', message); };
const escape = text => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const IMAGE_HELP = 'Write it as ![description](images/photo.png) for a file next to the article, or ![description](https://example.com/photo.png) for a web image, alone in its own paragraph. Put angle brackets around paths with spaces: ![description](<my photo.png>). Do not replace the image with a link. To show image syntax as text, wrap it in backticks.';

// Trust the content, not the name: web links often have a missing or misleading extension.
function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mime: 'image/png', ext: '.png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mime: 'image/jpeg', ext: '.jpg' };
  if (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return { mime: 'image/gif', ext: '.gif' };
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
}

// Image syntax the parser did not recognize would otherwise be pasted into Medium as prose.
function rejectUnparsedImages(token) {
  if (token.type !== 'inline') return;
  const text = token.children.map(child => child.type === 'text' ? child.content : /break$/.test(child.type) ? '\n' : ' ').join('');
  const found = text.match(/<img\b[^\n]*|!\[\[[^\n]*|!\[[^\]]*\]\s*[([][^\n]*/i)
    || text.trim().match(/^(?:https?:\/\/|\.{0,2}\/)?\S+\.(?:png|jpe?g|gif|webp|svg|avif)(?:\?\S*)?$/i);
  if (found) fail(`This image would be pasted as plain text: ${found[0].trim().slice(0, 120)}. ${IMAGE_HELP}`);
}

export async function prepare({ title, markdown_path, tags = [] }, { download = downloadImage } = {}) {
  const sourcePath = resolve(markdown_path);
  const source = await readFile(sourcePath, 'utf8');
  if (source.length > 500000 || !source.trim()) fail('Article must contain text and be smaller than 500 KB.');
  if (source.includes('MEDIUM_SLOT_')) fail('MEDIUM_SLOT_ is reserved for insertion markers.');
  const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
  const tokens = md.parse(source, {});
  const assets = [];
  const codes = [];
  for (const token of tokens) {
    if (['table_open', 'blockquote_open', 'hr', 'html_block'].includes(token.type)) fail(`Unsupported Markdown block: ${token.type}. Use paragraphs, headings, lists, code and images.`);
    if (token.type === 'heading_open' && ['h1', 'h5', 'h6'].includes(token.tag)) fail('Supply the article title separately; body headings must use ##, ###, or ####.');
    if (['bullet_list_open', 'ordered_list_open'].includes(token.type) && token.level > 0) fail('Nested lists are not supported; flatten the list.');
    if (token.type === 'ordered_list_open' && token.attrGet('start') && token.attrGet('start') !== '1') fail('Numbered lists must start at 1.');
    if (token.type === 'fence' || token.type === 'code_block') {
      if (!token.content.trim()) fail('Empty code blocks are not supported.');
      if (token.level) fail('Place code blocks outside lists.');
      token.meta = { marker: `MEDIUM_SLOT_CODE_${codes.length}` };
      codes.push({ marker: token.meta.marker, text: codeText(token.content), language: token.info.trim().split(/\s+/)[0] || '' });
    }
    rejectUnparsedImages(token);
    const images = token.children?.filter(child => child.type === 'image') || [];
    if (!images.length) continue;
    if (token.level !== 1 || token.children.filter(child => child.type === 'image' || (child.type !== 'softbreak' && child.content?.trim() !== '')).length !== 1 || images.length !== 1) fail('Each image must be alone in its own paragraph, outside lists.');
    const image = images[0];
    const alt = prose(image.content);
    // Alt text is optional (user preference); when present it must fit Medium's 500-character limit.
    if (alt.length > 500) fail('Image alt text must be at most 500 characters.');
    const link = image.attrGet('src');
    const remote = /^https?:\/\//i.test(link);
    if (!remote && /^[a-z]+:|^\/\//i.test(link)) fail(`Unsupported image link: ${link.slice(0, 120)}. ${IMAGE_HELP}`);
    const src = remote ? link : decodeURIComponent(link);
    const bytes = remote ? await download(link) : await readFile(resolve(dirname(sourcePath), src));
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) fail(`Image must be between 1 byte and 20 MB: ${src}`);
    const type = imageType(bytes);
    if (!type) fail(`Not a PNG, JPEG, GIF or WebP image: ${src}`);
    image.meta = { marker: `MEDIUM_SLOT_IMAGE_${assets.length}` };
    assets.push({ marker: image.meta.marker, alt, mime: type.mime, hash: digest(bytes), ext: type.ext, bytes });
  }
  md.renderer.rules.fence = md.renderer.rules.code_block = (ts, i) => `<p>${ts[i].meta.marker}</p>\n`;
  md.renderer.rules.image = (ts, i) => ts[i].meta.marker;
  const body = md.renderer.render(tokens, md.options, {});
  const html = `<h1>${escape(title)}</h1>\n${body}`;
  const { document } = parseHTML(`<html><body>${body}</body></html>`);
  const blocks = [...document.querySelectorAll('h2,h3,h4,p,li')].filter(el => !(el.tagName === 'P' && el.closest('li'))).map(el => {
    const text = prose(el.textContent);
    const image = assets.find(a => a.marker === text);
    const code = codes.find(c => c.marker === text);
    if (image) return { kind: 'image', marker: image.marker, alt: image.alt, hash: image.hash };
    if (code) return { kind: 'code', ...code };
    return { kind: el.tagName === 'LI' ? 'list-item' : /^H/.test(el.tagName) ? 'heading' : 'paragraph', text,
      ...(el.tagName === 'LI' ? { ordered: el.parentElement.tagName === 'OL' } : {}),
      links: [...el.querySelectorAll('a')].map(a => ({ text: prose(a.textContent), href: a.getAttribute('href') })) };
  }).filter(b => b.text || b.kind === 'image');
  if (!blocks.length) fail('Article body is empty.');
  const identity = { title, tags, html, blocks, imageHashes: assets.map(a => a.hash) };
  const hash = digest(JSON.stringify(identity));
  const id = hash.slice(0, 24);
  await mkdir(join(folder(id), 'assets'), { recursive: true, mode: 0o700 });
  const images = [];
  for (const asset of assets) {
    const { bytes, ...metadata } = asset;
    const file = join(folder(id), 'assets', `${images.length}${asset.ext}`);
    await writeFile(file, bytes, { mode: 0o600 });
    images.push({ ...metadata, file });
  }
  const result = { id, hash, title, tags, sourcePath, html, blocks, images, codes };
  await writeJson(join(folder(id), 'package.json'), result);
  return { package_id: id, title, blocks: blocks.length, images: images.length, code_blocks: codes.length };
}

export async function loadPackage(id) {
  const pkg = await readJson(join(folder(id), 'package.json'));
  const identity = { title: pkg.title, tags: pkg.tags, html: pkg.html, blocks: pkg.blocks, imageHashes: pkg.images.map(a => a.hash) };
  if (digest(JSON.stringify(identity)) !== pkg.hash || pkg.hash.slice(0, 24) !== id) throw new WorkflowError('PACKAGE_CHANGED', 'Prepared article package has changed. Prepare a new package.');
  for (const image of pkg.images) if (digest(await readFile(image.file)) !== image.hash) throw new WorkflowError('IMAGE_CHANGED', 'A prepared image has changed. Prepare a new package.');
  return pkg;
}
