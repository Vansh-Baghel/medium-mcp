import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHTML } from 'linkedom';

const temp = await mkdtemp(join(tmpdir(), 'medium-mcp-tests-'));
process.env.MEDIUM_PUBLISHER_STATE = join(temp, 'state');
const { prepare, loadPackage } = await import('../src/prepare.js');
const { inspectDocument } = await import('../src/dom.js');
const { compare, fingerprint, assertPublishAllowed } = await import('../src/verify.js');
const { Workflow } = await import('../src/workflow.js');
const { saveJournal, exclusive, WorkflowError } = await import('../src/core.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64');
await writeFile(join(temp, 'diagram.png'), png);
const markdown = 'Intro with **bold** and [a link](https://example.com).\n\n## Keep the code\n\n```python\ndef send():\n    value = "hello"\n\n    return value\n```\n\n![Diagram with one pixel](diagram.png)\n\nFinal paragraph.\n';
await writeFile(join(temp, 'article.md'), markdown);
const prepared = await prepare({ title: 'Regression article', markdown_path: join(temp, 'article.md') });
const pkg = await loadPackage(prepared.package_id);

function goodReport() {
  const html = '<div class="postArticle-content" contenteditable="true"><h3 class="graf--title">Regression article</h3><p>Intro with <strong>bold</strong> and <a href="https://example.com">a link</a>.</p><h3>Keep the code</h3><pre><span class="pre--content">def send():<br>    value = "hello"<br><br>    return value</span><div class="codeBlockMenu-button">Auto (Python)</div></pre><figure><img src="https://cdn-images-1.medium.com/max/800/1*test.png" alt="Diagram with one pixel"><figcaption>Caption</figcaption></figure><p>Final paragraph.</p></div><span>Saved</span>';
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  const img = document.querySelector('img'); img.complete = true; img.naturalWidth = 1; img.naturalHeight = 1;
  return inspectDocument(document);
}
const report = goodReport();
const state = { id: pkg.id, completed: { MEDIUM_SLOT_CODE_0: { text: pkg.codes[0].text }, MEDIUM_SLOT_IMAGE_0: { imageId: '1*test.png' } } };

test('preparation is repeatable and freezes the images', async () => {
  const again = await prepare({ title: pkg.title, markdown_path: join(temp, 'article.md') });
  assert.equal(again.package_id, pkg.id);
  assert.equal(pkg.images.length, 1); assert.equal(pkg.codes.length, 1);
  assert.match(pkg.codes[0].text, /\n    value/);
  assert.equal((await readFile(pkg.images[0].file)).equals(png), true);
});
test('native code extraction preserves indentation and blank lines, excludes language menus', () => {
  assert.equal(report.blocks[2].text, 'def send():\n    value = "hello"\n\n    return value');
  assert.deepEqual(compare(pkg, report, state).issues, []);
});
test('Medium smart apostrophes and redirected links preserve prose and destinations', () => {
  const expected = structuredClone(pkg), actual = structuredClone(report);
  expected.blocks[0].text = "The user's guide.";
  actual.blocks[0].text = 'The user’s guide.';
  // Browser serialization can also reorder object properties.
  actual.blocks[0].links = [{ href: 'https://medium.com/r/?url=https%3A%2F%2Fexample.com', text: 'a link' }];
  assert.equal(compare(expected, actual, state).ok, true);
  for (const href of [
    'https://medium.com/r/?url=https%3A%2F%2Fother.example',
    'https://evil.example/r/?url=https%3A%2F%2Fexample.com',
    'https://medium.com/r/?url=https%3A%2F%2Fexample.com&other=1'
  ]) {
    actual.blocks[0].links[0].href = href;
    assert.equal(compare(expected, actual, state).ok, false);
  }
});
test('prose normalization never accepts smart quotes or whitespace changes in code', () => {
  const expected = structuredClone(pkg), actual = structuredClone(report);
  expected.blocks[2].text = "value = 'hello'";
  actual.blocks[2].text = 'value = ‘hello’';
  assert.equal(compare(expected, actual, state).ok, false);
  actual.blocks[2].text = " value = 'hello'";
  assert.equal(compare(expected, actual, state).ok, false);
});
test('regressions block verification: invisible images, missing alt, swapped images, save failure, lost prose, flattened code', () => {
  for (const mutate of [
    r => { r.blocks[3].src = ''; },
    r => { r.blocks[3].src = 'blob:https://medium.com/id'; },
    r => { r.blocks[3].width = 0; },
    r => { r.blocks[3].complete = false; },
    r => { r.blocks[3].alt = ''; },
    r => { r.blocks[3].imageId = 'different'; },
    r => { r.saveError = true; },
    r => { r.blocks.pop(); },
    r => { r.blocks[2].text = r.blocks[2].text.replaceAll('\n', ' '); },
    r => { r.blocks[2].text = r.blocks[2].text.replaceAll('    ', ''); },
    r => { r.placeholders.push('MEDIUM_SLOT_IMAGE_0'); }
  ]) { const changed = structuredClone(report); mutate(changed); assert.equal(compare(pkg, changed, state).ok, false); }
});
test('publish requires current, unchanged, persisted verification and rejects repeat attempts', () => {
  const receipt = { token: 'receipt', at: Date.now(), hash: pkg.hash, fingerprint: fingerprint(report) };
  const ready = { ...state, receipt };
  assert.doesNotThrow(() => assertPublishAllowed(pkg, ready, report, 'receipt'));
  assert.throws(() => assertPublishAllowed(pkg, state, report, 'receipt'), { code: 'VERIFICATION_REQUIRED' });
  assert.throws(() => assertPublishAllowed(pkg, ready, report, 'wrong'), { code: 'VERIFICATION_REQUIRED' });
  assert.throws(() => assertPublishAllowed(pkg, ready, report, 'receipt', Date.now() + 1000000), { code: 'VERIFICATION_REQUIRED' });
  assert.throws(() => assertPublishAllowed(pkg, ready, { ...report, saved: false }, 'receipt'), { code: 'NOT_SAVED' });
  assert.throws(() => assertPublishAllowed(pkg, { ...ready, publishAttempt: {} }, report, 'receipt'), { code: 'PUBLISH_ALREADY_ATTEMPTED' });
});
test('publication without verification never touches the browser', async () => {
  const workflow = new Workflow(() => { assert.fail('Browser must not be opened'); });
  await assert.rejects(workflow.publish(pkg.id, 'missing'), { code: 'VERIFICATION_REQUIRED' });
});
test('draft creation retry reuses the journaled tab', async () => {
  let newTabs = 0;
  const fake = { session: 'test-session', connect: async () => {}, focus: async () => {}, guard: async () => {}, newTab: async () => { newTabs++; return { targetId: 'owned-tab' }; }, waitEditor: async () => ({ editor: true, url: 'https://medium.com/p/123abc/edit', title: '', blocks: [] }) };
  const workflow = new Workflow(() => fake);
  await workflow.create(pkg.id); await workflow.create(pkg.id);
  assert.equal(newTabs, 1);
});
test('ambiguous creation cannot create duplicate drafts', async () => {
  await saveJournal({ id: pkg.id, phase: 'creating' });
  const workflow = new Workflow(() => ({ connect: async () => {}, newTab: async () => assert.fail('Duplicate draft') }));
  await assert.rejects(workflow.create(pkg.id), { code: 'CREATE_UNCERTAIN' });
});
test('cross-process lock rejects overlapping operations', async () => {
  await exclusive(async () => { await assert.rejects(exclusive(async () => {}), { code: 'BUSY' }); });
});
test('preflight rejects overlong alt, unsupported image links, nested layouts and missing files', async () => {
  for (const source of [`![${'a'.repeat(501)}](diagram.png)`, '![Alt](ftp://example.com/image.png)', '![Alt](//example.com/image.png)', '![Alt](missing.png)', '## Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |', '- outer\n  - inner', 'Text ![Alt](diagram.png)']) {
    await writeFile(join(temp, 'bad.md'), source);
    await assert.rejects(prepare({ title: 'Invalid', markdown_path: join(temp, 'bad.md') }));
  }
});
test('image syntax that would be pasted as text is rejected', async () => {
  const bad = ['<img src="https://example.com/a.png" alt="A">', '<img\nsrc="a.png">', '![[a.png]]', 'Text ![[a.png]] more', '- ![[a.png]]', '![A](my a.png)', '![A][missing]', 'https://example.com/a.png', 'images/a.png'];
  for (const text of bad) {
    await writeFile(join(temp, 'image-text.md'), `Intro.\n\n${text}\n\nEnd.`);
    await assert.rejects(prepare({ title: 'Image text', markdown_path: join(temp, 'image-text.md') }), e => e.code === 'INVALID_ARTICLE' && /pasted as plain text/.test(e.message), text);
  }
});
test('image syntax inside code and ordinary mentions of image files are accepted', async () => {
  const good = ['Use `<img src="a.png">` or `![[a.png]]`.', '```html\n<img src="a.png">\n```', 'Open logo.png in an editor.', 'Wow![1]', '[Full size](https://example.com/a.png)'];
  for (const text of good) {
    await writeFile(join(temp, 'image-code.md'), `Intro.\n\n${text}\n\nEnd.`);
    await prepare({ title: 'Image code', markdown_path: join(temp, 'image-code.md') });
  }
});
test('images without alt text are accepted', async () => {
  await writeFile(join(temp, 'noalt.md'), 'Intro\n\n![](diagram.png)');
  const ok = await prepare({ title: 'No alt', markdown_path: join(temp, 'noalt.md') });
  assert.equal(ok.images, 1);
});
test('modified prepared assets are rejected before browser access', async () => {
  await writeFile(pkg.images[0].file, Buffer.from('changed'));
  await assert.rejects(loadPackage(pkg.id), { code: 'IMAGE_CHANGED' });
});
test.after(async () => { await rm(temp, { recursive: true, force: true }); });
test('advanceAll repeats single steps, then verifies', async () => {
  const { Workflow } = await import('../src/workflow.js');
  const wf = new Workflow();
  const results = [{ phase: 'writing', inserted: 'article text' }, { inserted: 'image' }, { inserted: 'code' }, { phase: 'content_complete' }];
  wf.advance = async () => results.shift();
  wf.verify = async id => ({ package_id: id, verification_receipt: 'r' });
  const fresh = await prepare({ title: 'All', markdown_path: join(temp, 'noalt.md') });
  const out = await wf.advanceAll(fresh.package_id);
  assert.deepEqual(out.inserted, ['article text', 'image', 'code']);
  assert.equal(out.phase, 'verified');
  assert.equal(out.verification_receipt, 'r');
});
test('advanceAll tells the agent not to rewrite when only verification fails', async () => {
  const { Workflow } = await import('../src/workflow.js');
  const wf = new Workflow();
  const results = [{ phase: 'writing', inserted: 'article text' }, { phase: 'content_complete' }];
  wf.advance = async () => results.shift();
  wf.verify = async () => { throw new WorkflowError('WAIT_FAILED', 'Timed out waiting for Medium to show Saved.'); };
  const fresh = await prepare({ title: 'All fail', markdown_path: join(temp, 'noalt.md') });
  await assert.rejects(wf.advanceAll(fresh.package_id), error => error.code === 'WAIT_FAILED' && /do not write the content again/.test(error.recovery));
});
test('draftArticle prepares, creates, writes and verifies, keeping the browser attached', async () => {
  const wf = new Workflow();
  const calls = [];
  wf.create = async id => { calls.push('create'); return { package_id: id }; };
  wf.advanceAll = async id => { calls.push('write+verify'); return { package_id: id, phase: 'verified', verification_receipt: 'r' }; };
  wf.applySettings = async () => { calls.push('topics'); return { topics: ['AI'], notify_subscribers: false }; };
  wf.disconnect = async () => { calls.push('disconnect'); };
  const out = await wf.draftArticle({ title: 'One call', markdown_path: join(temp, 'noalt.md') });
  assert.deepEqual(calls, ['create', 'write+verify', 'topics']);
  assert.equal(out.ready_to_publish, true);
  assert.equal(out.verification_receipt, 'r');
  const again = await wf.draftArticle({ title: 'One call', markdown_path: join(temp, 'noalt.md') });
  assert.equal(again.package_id, out.package_id);
  wf.advanceAll = async () => { throw new WorkflowError('WAIT_FAILED', 'Timed out.'); };
  await assert.rejects(wf.draftArticle({ title: 'One call', markdown_path: join(temp, 'noalt.md') }), e => e.recovery.includes(out.package_id));
  assert.equal(calls.includes('disconnect'), false);
});
test('draftArticles runs every article in order and keeps going after a failure', async () => {
  const wf = new Workflow();
  const seen = [];
  wf.draftArticle = async a => { seen.push(a.title); if (a.title === 'B') throw new WorkflowError('UPLOAD_UNCERTAIN', 'Upload unclear.'); return { package_id: a.title, verification_receipt: 'r' }; };
  const out = await wf.draftArticles([{ title: 'A' }, { title: 'B' }, { title: 'C' }]);
  assert.deepEqual(seen, ['A', 'B', 'C']);
  assert.equal(out.drafted, 2); assert.equal(out.failed, 1);
  assert.equal(out.results[1].code, 'UPLOAD_UNCERTAIN');
});
test('connect discards a headless browser and refuses to work in one', async () => {
  const { AgentBrowser } = await import('../src/browser.js');
  const make = headlessRuns => {
    const b = new AgentBrowser('test'); const calls = []; let runs = 0;
    b.command = async args => { calls.push(args.includes('close') ? 'close' : 'attach'); return {}; };
    b.evaluate = async () => runs++ < headlessRuns;
    return { b, calls };
  };
  const once = make(1); await once.b.connect();
  assert.deepEqual(once.calls, ['attach', 'close', 'attach']);
  const stuck = make(5);
  await assert.rejects(stuck.b.connect(), { code: 'NOT_ATTACHED' });
});
