import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { inspectDocument } from './dom.js';
import { WorkflowError } from './core.js';

export const EDIT_URL = /^https:\/\/medium\.com\/p\/[a-f0-9]+\/edit$/;
export const NEW_URL = 'https://medium.com/new-story';
// Every article shares one Agent Browser session. Each new connection to Chrome
// can trigger Chrome's remote-debugging permission prompt, so the session stays
// attached between articles until medium_disconnect or server shutdown.
// (Do not add --idle-timeout: with --auto-connect it leaves later commands on a
// headless browser instead of the user's Chrome.)
export const SHARED_SESSION = process.env.MEDIUM_PUBLISHER_SESSION || 'medium-publisher';

export class AgentBrowser {
  constructor(session) { this.session = session; }
  async command(args, input) {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.env.AGENT_BROWSER_BIN || 'agent-browser', ['--session', this.session, ...args, '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { child.kill(); reject(new WorkflowError('BROWSER_TIMEOUT', 'Agent Browser timed out.', 'Inspect the recorded draft before retrying; the last action may have completed.')); }, 45000);
      child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 12000000) child.kill(); });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new WorkflowError('BROWSER_UNAVAILABLE', 'Agent Browser returned no usable response.', stderr.slice(0, 300))); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input || '');
    });
    if (!result.success) throw new WorkflowError('BROWSER_ERROR', result.error || 'Agent Browser command failed.', 'Keep the current draft open. Inspect it before resuming.');
    return result.data;
  }
  async evaluate(fn, ...args) {
    return (await this.command(['eval', '--stdin'], `(${fn.toString()})(...${JSON.stringify(args)})`)).result;
  }
  // Unpinned so the shared session can see and switch to any draft tab,
  // including drafts opened earlier or reopened by hand. Every operation is
  // serialized and switches to the journaled draft tab by target ID first.
  // If the session was ever started without --auto-connect, Agent Browser keeps
  // driving its own headless browser and ignores later --auto-connect flags.
  // Detect that, discard it and reattach once, so work never lands in the
  // wrong browser.
  async connect() {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.command(['--auto-connect', '--no-pin-tab', 'tab', 'list']);
      const headless = await this.evaluate(() => navigator.userAgent.includes('HeadlessChrome'));
      if (!headless) return;
      await this.command(['close']).catch(() => {});
    }
    throw new WorkflowError('NOT_ATTACHED', 'Agent Browser is running its own browser instead of your Chrome.', "Make sure Chrome is open and approve its remote-debugging prompt if it is showing, then retry.");
  }
  async tabs() { return (await this.command(['tab', 'list'])).tabs; }
  async focus(targetId) {
    const tab = (await this.tabs()).find(tab => tab.targetId === targetId);
    if (!tab) throw new WorkflowError('DRAFT_TAB_CLOSED', 'The working draft tab was closed.', 'Open the journaled draft URL in Chrome; use medium_resume_draft to explicitly reconnect and validate it.');
    await this.command(['tab', tab.tabId]);
    return tab;
  }
  async newTab(url) { return this.command(['tab', 'new', url]); }
  async closeTab(targetId) {
    const tab = (await this.tabs()).find(tab => tab.targetId === targetId);
    if (tab) await this.command(['tab', 'close', tab.tabId]);
  }
  async inspect() {
    return this.evaluate(inspectDocument);
  }
  async waitFor(check, description, ms = 20000) {
    const until = Date.now() + ms;
    do { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 400)); } while (Date.now() < until);
    throw new WorkflowError('WAIT_FAILED', `Timed out waiting for ${description}.`, 'Inspect the draft; do not repeat a mutation blindly.');
  }
  // Medium keeps a brand-new draft at /new-story until its first content is
  // entered, then moves it to /p/<id>/edit. allowNew accepts that empty stage.
  async waitEditor({ allowNew = false } = {}) {
    return this.waitFor(async () => {
      const report = await this.inspect();
      if (report.blocked) throw new WorkflowError('MEDIUM_BLOCKED', 'Medium is blocking the existing Chrome session.');
      return report.editor && (EDIT_URL.test(report.url) || (allowNew && report.url === NEW_URL)) && report;
    }, 'the signed-in Medium editor');
  }
  async waitDraftUrl() {
    return this.waitFor(async () => { const url = await this.evaluate(() => location.href); return EDIT_URL.test(url) && url; }, 'Medium to assign the draft URL');
  }
  async guard(url, { allowNew = false } = {}) {
    const current = await this.evaluate(() => location.href);
    if (current !== url || !(EDIT_URL.test(current) || (allowNew && current === NEW_URL))) throw new WorkflowError('WRONG_PAGE', 'Chrome is no longer on the expected draft.', 'Return to the journaled draft before resuming.');
  }
  async paste(selector, text, html) {
    return this.evaluate((selector, text, html) => {
      const matches = document.querySelectorAll(selector);
      if (matches.length !== 1) throw Error('Expected one paste target.');
      const element = matches[0];
      const editable = element.closest('[contenteditable="true"]') || element;
      editable.focus();
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const transfer = new DataTransfer();
      transfer.setData('text/plain', text);
      if (html) transfer.setData('text/html', html);
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      return true;
    }, selector, text, html);
  }
  async clearMarker(name, marker) {
    const selector = `.postArticle-content p[name="${name}"]`;
    await this.command(['click', selector]);
    await this.evaluate((selector, marker) => {
      const p = document.querySelector(selector);
      if (!p || p.textContent !== marker) throw Error('Marker changed; refusing to remove prose.');
      const range = document.createRange(); range.selectNodeContents(p);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    }, selector, marker);
    await this.command(['press', 'Backspace']);
    await this.evaluate(selector => {
      const p = document.querySelector(selector);
      if (!p || p.textContent.trim()) throw Error('Marker did not become an empty paragraph.');
    }, selector);
  }
  async createCode(name) {
    const codeCount = await this.evaluate(() => document.querySelectorAll('.postArticle-content pre').length);
    await this.command(['click', `.postArticle-content p[name="${name}"]`]);
    // Medium can ignore the first toggle click while it repositions the "+"
    // control next to the newly selected paragraph. Check the code button's real
    // visibility and retry the toggle a few times instead of trusting its title.
    const codeVisible = () => this.evaluate(() => {
      const button = document.querySelector('button[data-action="inline-menu-code-block"]');
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 30) return false;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit === button || button.contains(hit);
    });
    await new Promise(r => setTimeout(r, 500));
    let opened = await codeVisible();
    for (let attempt = 0; attempt < 3 && !opened; attempt++) {
      const menuOpen = await this.evaluate(() => document.querySelector('button[data-action="inline-menu"]')?.getAttribute('title') === 'Close menu');
      if (menuOpen) await this.command(['click', 'button[data-action="inline-menu"]']);
      await new Promise(r => setTimeout(r, 300));
      await this.command(['click', 'button[data-action="inline-menu"]']);
      try { opened = await this.waitFor(codeVisible, 'the code insertion menu to open', 3000); } catch { opened = false; }
    }
    if (!opened) throw new WorkflowError('WAIT_FAILED', 'Timed out waiting for the code insertion menu to open.', 'Inspect the draft; do not repeat a mutation blindly.');
    await this.command(['click', 'button[data-action="inline-menu-code-block"]']);
    await this.waitFor(() => this.evaluate(count => document.querySelectorAll('.postArticle-content pre').length === count + 1, codeCount), 'the native code block');
  }
  async upload(name, image) {
    await this.command(['click', `.postArticle-content p[name="${name}"]`]);
    return this.evaluate((name, data, fileName, mime) => {
      const p = document.querySelector(`.postArticle-content p[name="${name}"]`);
      if (!p || p.textContent.trim()) throw Error('Image target must be an empty paragraph.');
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const transfer = new DataTransfer(); transfer.items.add(new File([bytes], fileName, { type: mime }));
      p.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      return true;
    }, name, (await readFile(image.file)).toString('base64'), basename(image.file), image.mime);
  }
  async setAlt(name, alt) {
    // Use Medium's own dialog so alt text reaches the saved story model.
    await this.command(['click', `.postArticle-content figure[name="${name}"]`]);
    await this.command(['click', 'button[data-action="alt"]']);
    await this.paste('.js-textAreaEditor[contenteditable="true"]', alt);
    await this.command(['click', 'button[data-action="overlay-submit"]']);
  }
  async ref(role, name) {
    const snapshot = await this.command(['snapshot', '-i']);
    const matches = Object.entries(snapshot.refs || {}).filter(([, value]) => value.role === role && value.name === name);
    if (matches.length !== 1) throw new WorkflowError('UI_CHANGED', `Expected one ${role} named ${name}.`, 'Inspect the current Medium controls; do not guess a publish button.');
    return `@${matches[0][0]}`;
  }
  async topicInputRef() {
    const snapshot = await this.command(['snapshot', '-i']);
    const matches = Object.entries(snapshot.refs || {}).filter(([, value]) => value.role === 'combobox' && ['Add a topic...', 'Add more topics...'].includes(value.name));
    if (matches.length !== 1) throw new WorkflowError('UI_CHANGED', 'Expected one Medium topic input.', 'Inspect the current publication settings; do not guess a topic control.');
    return `@${matches[0][0]}`;
  }
  async waitSettingsPage() {
    await this.waitFor(async () => {
      const snapshot = await this.command(['snapshot', '-i']);
      return Object.values(snapshot.refs || {}).some(r => r.role === 'heading' && r.name === 'Story preview');
    }, 'the publication settings page');
  }
  async currentTopics() {
    const snapshot = await this.command(['snapshot', '-i']);
    return Object.values(snapshot.refs || {}).filter(r => r.role === 'button' && r.name.startsWith('Remove ')).map(r => r.name.slice(7));
  }
  // Adds only the topics that are missing, so it is safe to run again on a
  // draft whose topics were already set while drafting.
  async addTopics(tags) {
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    const existing = await this.currentTopics();
    for (const tag of tags) {
      if (existing.some(t => same(t, tag))) continue;
      await this.command(['fill', await this.topicInputRef(), tag]);
      const option = await this.waitFor(async () => {
        const snapshot = await this.command(['snapshot', '-i']);
        const match = Object.entries(snapshot.refs || {}).find(([, r]) => ['option', 'button'].includes(r.role) && (same(r.name, tag) || r.name.toLowerCase().startsWith(`${tag.toLowerCase()} (`)));
        return match && `@${match[0]}`;
      }, `the ${tag} topic`, 10000);
      await this.command(['click', option]);
    }
    const topics = await this.currentTopics();
    const missing = tags.filter(tag => !topics.some(t => same(t, tag)));
    if (missing.length) throw new WorkflowError('TOPICS_NOT_SET', `Medium did not keep these topics: ${missing.join(', ')}.`, 'Check the spelling against Medium topic names, or add them on the publish settings page.');
    return topics;
  }
  async setNotify(notify) {
    const snapshot = await this.command(['snapshot', '-i']);
    const boxes = Object.entries(snapshot.refs || {}).filter(([, r]) => r.role === 'checkbox' && r.name.startsWith('Notify your subscribers'));
    if (boxes.length !== 1) throw new WorkflowError('UI_CHANGED', 'Could not determine the subscriber notification setting.');
    await this.command([notify ? 'check' : 'uncheck', `@${boxes[0][0]}`]);
  }
  async disconnect() { await this.command(['close']); }
}
