import { digest, prose, WorkflowError } from './core.js';

// Medium applies smart quotes and apostrophes to prose and wraps outbound links. Compare
// those representations semantically while keeping native code byte-exact.
function comparableProse(text) {
  return prose(text).replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}
function linkDestination(href) {
  try {
    const url = new URL(href);
    if (url.origin === 'https://medium.com' && url.pathname === '/r/' && !url.username && !url.password && url.searchParams.size === 1 && !url.hash) {
      const target = url.searchParams.get('url');
      if (target && /^https?:\/\//.test(target)) return target;
    }
  } catch {}
  return href;
}
function comparableLinks(links = []) {
  return links.map(link => ({ text: comparableProse(link.text), href: linkDestination(link.href) }));
}

export function compare(pkg, report, state = {}, { partial = false, publicPage = false } = {}) {
  const issues = [];
  if (report.blocked) issues.push('Medium is blocking this session.');
  if (report.saveError) issues.push('Medium reports a save error.');
  if (!report.editor && !publicPage) issues.push('Editable Medium story not found.');
  if (comparableProse(report.title) !== comparableProse(pkg.title)) issues.push('Title differs from the prepared title.');
  if (report.blocks.length !== pkg.blocks.length) issues.push(`Expected ${pkg.blocks.length} content blocks; found ${report.blocks.length}.`);
  for (let i = 0; i < pkg.blocks.length; i++) {
    const expected = pkg.blocks[i], actual = report.blocks[i];
    if (!actual) continue;
    const isPending = expected.marker && !state.completed?.[expected.marker];
    if (partial && isPending && actual.kind === 'paragraph' && actual.text === expected.marker) continue;
    if (expected.kind !== actual.kind) { issues.push(`Block ${i + 1}: expected ${expected.kind}, found ${actual.kind}.`); continue; }
    if (expected.kind === 'image') {
      if (!actual.src.startsWith('https://') || !actual.complete || actual.width < 1 || actual.height < 1) issues.push(`Image ${i + 1} is not fully uploaded and loaded.`);
      if (actual.alt !== expected.alt) issues.push(`Image ${i + 1} has missing or different alt text.`);
      const stored = state.completed?.[expected.marker];
      if (stored?.imageId && stored.imageId !== actual.imageId) issues.push(`Image ${i + 1} differs from the uploaded file.`);
    } else if (expected.kind === 'code' ? expected.text !== actual.text : comparableProse(expected.text) !== comparableProse(actual.text)) issues.push(`Block ${i + 1}: ${expected.kind === 'code' ? 'code or indentation' : 'text'} differs.`);
    else if (expected.kind === 'list-item' && expected.ordered !== actual.ordered) issues.push(`Block ${i + 1}: list type changed.`);
    else if (expected.links && JSON.stringify(comparableLinks(expected.links)) !== JSON.stringify(comparableLinks(actual.links))) issues.push(`Block ${i + 1}: links changed.`);
  }
  if (!partial && report.placeholders.length) issues.push('Unfinished image or code markers remain.');
  return { ok: issues.length === 0, issues, image_count: report.blocks.filter(b => b.kind === 'image').length, code_blocks: report.blocks.filter(b => b.kind === 'code').length };
}
export function fingerprint(report) {
  // Medium may serve a different image resolution after a reload, so identify
  // images by their server ID and aspect ratio instead of rendered pixel size.
  return digest(JSON.stringify({ title: report.title, blocks: report.blocks.map(({ name, src, width, height, ...block }) =>
    block.kind === 'image' && width && height ? { ...block, ratio: Math.round((width / height) * 100) / 100 } : block) }));
}
export function assertMatch(result) {
  if (!result.ok) throw new WorkflowError('CONTENT_MISMATCH', result.issues.join(' '), 'Inspect the draft. Do not overwrite it or publish until it matches the prepared article.');
}
export function assertPublishAllowed(pkg, state, report, receipt, now = Date.now()) {
  if (state.publishAttempt) throw new WorkflowError('PUBLISH_ALREADY_ATTEMPTED', 'A publish attempt is already recorded.', 'Inspect the recorded result; do not click Publish again automatically.');
  if (!state.receipt || state.receipt.token !== receipt || state.receipt.hash !== pkg.hash || now - state.receipt.at > 15 * 60 * 1000) throw new WorkflowError('VERIFICATION_REQUIRED', 'A fresh persistence verification is required before publishing.');
  assertMatch(compare(pkg, report, state));
  if (!report.saved || report.saveError) throw new WorkflowError('NOT_SAVED', 'Medium has not confirmed that this draft is saved.');
  if (fingerprint(report) !== state.receipt.fingerprint) throw new WorkflowError('DRAFT_CHANGED', 'The draft changed after verification. Verify it again.');
}
