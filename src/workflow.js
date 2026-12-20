import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AgentBrowser, EDIT_URL, SHARED_SESSION } from './browser.js';
import { loadPackage, prepare } from './prepare.js';
import { journal, saveJournal, folder, writeJson, WorkflowError } from './core.js';
import { compare, assertMatch, fingerprint, assertPublishAllowed } from './verify.js';

export class Workflow {
  constructor(browserFactory = session => new AgentBrowser(session)) { this.browserFactory = browserFactory; }
  async context(id, focus = true) {
    const pkg = await loadPackage(id), state = await journal(id);
    const browser = this.browserFactory(SHARED_SESSION);
    if (state.session !== browser.session) { state.session = browser.session; await saveJournal(state); }
    await browser.connect();
    if (focus && state.targetId) {
      await browser.focus(state.targetId);
      const early = ['creating', 'empty', 'pasting'].includes(state.phase);
      if (early && !EDIT_URL.test(state.url || '')) {
        const report = await browser.waitEditor({ allowNew: true }); state.url = report.url; await saveJournal(state);
      }
      await browser.guard(state.url, { allowNew: early });
    }
    return { pkg, state, browser };
  }
  async status(id) {
    const pkg = await loadPackage(id), state = await journal(id);
    return { package_id: id, title: pkg.title, ...state, remaining: pkg.blocks.filter(b => b.marker && !state.completed?.[b.marker]).length };
  }
  async create(id) {
    const { pkg, state, browser } = await this.context(id, false);
    if (state.phase === 'published') return { ...state, message: 'This package was already published.' };
    if (state.targetId) {
      await browser.focus(state.targetId);
      if (['creating', 'empty'].includes(state.phase) && !EDIT_URL.test(state.url || '')) {
        const report = await browser.waitEditor({ allowNew: true }); state.url = report.url;
        if (state.phase === 'creating') {
          if (report.title || report.blocks.length) { await saveJournal(state); throw new WorkflowError('NOT_EMPTY', 'Refusing to overwrite a nonempty editor.'); }
          state.phase = 'empty'; state.completed = {};
        }
        await saveJournal(state);
      }
      await browser.guard(state.url, { allowNew: ['creating', 'empty'].includes(state.phase) });
      return { ...state, next: 'medium_write_next_block' };
    }
    if (state.phase === 'creating') throw new WorkflowError('CREATE_UNCERTAIN', 'Draft creation was interrupted.', 'Use medium_resume_draft with the existing draft URL. Do not create a second draft.');
    state.phase = 'creating'; state.session = browser.session;
    await saveJournal(state);
    const tab = await browser.newTab('https://medium.com/new-story');
    state.targetId = tab.targetId;
    await saveJournal(state);
    const report = await browser.waitEditor({ allowNew: true });
    state.url = report.url;
    state.phase = 'empty'; state.completed = {};
    await saveJournal(state);
    if (report.title || report.blocks.length) throw new WorkflowError('NOT_EMPTY', 'Refusing to overwrite a nonempty editor.');
    return { package_id: id, url: state.url, phase: state.phase, next: 'medium_write_next_block' };
  }
  async resume(id, url) {
    if (!/^https:\/\/medium\.com\/p\/[a-f0-9]+\/edit$/.test(url)) throw new WorkflowError('INVALID_URL', 'Use a Medium draft editor URL.');
    const { pkg, state, browser } = await this.context(id, false);
    if (state.url && state.url !== url) throw new WorkflowError('WRONG_DRAFT', 'This package already belongs to a different draft.');
    const tab = (await browser.tabs()).find(t => t.url === url);
    if (!tab) throw new WorkflowError('TAB_NOT_OPEN', 'Open the draft URL in your current Chrome session, then resume.');
    await browser.focus(tab.targetId);
    const report = await browser.waitEditor();
    if (report.title || report.blocks.length) {
      assertMatch(compare(pkg, report, state, { partial: true }));
      state.phase = 'writing';
    } else state.phase = 'empty';
    state.session = browser.session; state.targetId = tab.targetId; state.url = url; state.completed ||= {};
    await saveJournal(state);
    return { package_id: id, url, phase: state.phase };
  }
  async inspect(id) {
    const { pkg, state, browser } = await this.context(id);
    if (!state.url) throw new WorkflowError('NO_DRAFT', 'Create a draft first.');
    const report = await browser.inspect();
    return { package_id: id, ...report, validation: compare(pkg, report, state, { partial: true }) };
  }
  async advance(id) {
    const { pkg, state, browser } = await this.context(id);
    if (!state.url) throw new WorkflowError('NO_DRAFT', 'Create a draft first.');
    if (state.publishAttempt) throw new WorkflowError('PUBLISH_ALREADY_ATTEMPTED', 'Inspect the recorded publish attempt before further edits.');
    state.receipt = null;
    let report = await browser.inspect();
    if (report.saveError) throw new WorkflowError('SAVE_ERROR', 'Medium cannot save this draft. Content was left in place.');
    if (state.phase === 'empty' || state.phase === 'pasting') {
      if (!report.title && !report.blocks.length) {
        state.phase = 'pasting'; await saveJournal(state);
        await browser.paste('.postArticle-content[contenteditable="true"]', pkg.title, pkg.html);
        report = await browser.waitFor(async () => { const r = await browser.inspect(); return r.title === pkg.title && r; }, 'article paste');
      }
      if (!EDIT_URL.test(state.url || '')) { state.url = await browser.waitDraftUrl(); await saveJournal(state); }
      assertMatch(compare(pkg, report, state, { partial: true }));
      state.phase = 'writing'; await saveJournal(state);
      return { package_id: id, phase: 'writing', inserted: 'article text', remaining: pkg.codes.length + pkg.images.length };
    }
    const index = pkg.blocks.findIndex(b => b.marker && !state.completed?.[b.marker]);
    if (index < 0) {
      assertMatch(compare(pkg, report, state));
      return { package_id: id, phase: 'content_complete', next: 'medium_verify_draft' };
    }
    const expected = pkg.blocks[index];
    if (!state.pending) {
      assertMatch(compare(pkg, report, state, { partial: true }));
      const target = report.blocks[index];
      if (target.kind !== 'paragraph' || target.text !== expected.marker || !/^[\w-]+$/.test(target.name)) throw new WorkflowError('MARKER_MISSING', 'The expected insertion marker was not found.');
      state.pending = { marker: expected.marker, index, name: target.name, stage: 'clear' };
      await saveJournal(state);
    }
    const pending = state.pending;
    if (pending.marker !== expected.marker) throw new WorkflowError('STATE_MISMATCH', 'Pending operation does not match the next content block.');
    // Validate all neighboring content even after interruption between clearing and inserting.
    const empty = await browser.evaluate(name => {
      const p = document.querySelector(`.postArticle-content p[name="${name}"]`);
      return !!p && !p.textContent.trim();
    }, pending.name);
    const surrounding = structuredClone(report);
    const placeholder = { kind: 'paragraph', text: expected.marker, links: [] };
    if (empty) surrounding.blocks.splice(index, 0, placeholder);
    else surrounding.blocks[index] = placeholder;
    assertMatch(compare(pkg, surrounding, state, { partial: true }));
    const actual = report.blocks[index];
    if (!empty && actual?.kind === 'paragraph' && actual.text === expected.marker) await browser.clearMarker(pending.name, expected.marker);
    else if (!empty && actual?.kind !== expected.kind) throw new WorkflowError('TARGET_CHANGED', 'The insertion target changed. No content was removed.');
    if (expected.kind === 'code') {
      let current = (await browser.inspect()).blocks[index];
      if (current?.kind !== 'code') { pending.stage = 'code'; await saveJournal(state); await browser.createCode(pending.name); }
      current = (await browser.inspect()).blocks[index];
      if (current?.kind !== 'code' || !current.name) throw new WorkflowError('CODE_BLOCK_MISSING', 'Medium did not create a native code block.');
      if (current.text && current.text !== expected.text) throw new WorkflowError('CODE_CHANGED', 'Existing code differs; refusing to overwrite it.');
      if (!current.text) await browser.paste(`pre[name="${current.name}"] .pre--content`, expected.text);
    } else {
      let current = (await browser.inspect()).blocks[index];
      if (current?.kind !== 'image') {
        if (pending.stage === 'uploading') throw new WorkflowError('UPLOAD_UNCERTAIN', 'An image upload was attempted but its result is unclear.', 'Inspect the editor before retrying. A second upload could create a duplicate.');
        pending.stage = 'uploading'; await saveJournal(state);
        await browser.upload(pending.name, pkg.images.find(i => i.marker === expected.marker));
      }
      current = await browser.waitFor(async () => {
        const image = (await browser.inspect()).blocks[index];
        return image?.kind === 'image' && image.complete && image.width > 0 && image.src.startsWith('https://') && image;
      }, 'the uploaded image', 30000);
      pending.imageId ||= current.imageId;
      if (current.imageId !== pending.imageId) throw new WorkflowError('IMAGE_CHANGED', 'The image changed during upload.');
      pending.stage = 'alt'; await saveJournal(state);
      if (current.alt !== expected.alt) await browser.setAlt(current.name, expected.alt);
    }
    report = await browser.inspect();
    const newState = structuredClone(state);
    newState.completed ||= {};
    newState.completed[expected.marker] = expected.kind === 'image' ? { imageId: report.blocks[index]?.imageId } : { text: expected.text };
    assertMatch(compare(pkg, report, newState, { partial: true }));
    newState.pending = null;
    await saveJournal(newState);
    return { package_id: id, inserted: expected.kind, remaining: pkg.blocks.filter(b => b.marker && !newState.completed[b.marker]).length };
  }
  // Runs the same single-step advance repeatedly, so every per-block check and
  // journal write still applies. A failure stops the loop where it happened.
  // When the content is complete it also runs verify, so one call writes and checks.
  async advanceAll(id) {
    const pkg = await loadPackage(id);
    const steps = [];
    for (let i = 0; i < pkg.codes.length + pkg.images.length + 3; i++) {
      const result = await this.advance(id);
      if (result.inserted) steps.push(result.inserted);
      if (result.phase === 'content_complete') {
        try {
          const verified = await this.verify(id);
          return { ...verified, phase: 'verified', inserted: steps };
        } catch (error) {
          if (error instanceof WorkflowError) error.recovery = `All content was inserted, but the saved-draft check failed. ${error.recovery || ''} Run medium_verify_draft to check again; do not write the content again.`.trim();
          throw error;
        }
      }
    }
    throw new WorkflowError('STATE_MISMATCH', 'Insertion did not finish in the expected number of steps.', 'Call medium_status and inspect the draft.');
  }
  // Everything from Markdown to a verified draft in one call. No step in between
  // needs a decision, and the package ID is a hash of the article, so calling
  // this again with the same article resumes the same draft instead of making
  // a new one. The shared browser session stays attached so the next article
  // does not trigger Chrome's permission prompt; it detaches on medium_disconnect or server shutdown.
  async draftArticle(args) {
    const { package_id: id } = await prepare(args);
    try {
      const state = await journal(id);
      if (state.phase === 'published') return { package_id: id, already_published: true, url: state.publicUrl };
      await this.create(id);
      return await this.advanceAll(id);
    } catch (error) {
      if (error instanceof WorkflowError) error.recovery = `package_id ${id}. ${error.recovery || ''} Calling medium_draft_article again with the same article resumes this draft.`.trim();
      throw error;
    }
  }
  // Several articles in one call, one after another, over the same browser
  // connection. A failure is recorded and the remaining articles still run.
  async draftArticles(articles) {
    const results = [];
    for (const article of articles) {
      try { results.push({ title: article.title, ok: true, ...(await this.draftArticle(article)) }); }
      catch (error) { results.push({ title: article.title, ok: false, code: error.code || 'OPERATION_FAILED', message: error.message, recovery: error.recovery }); }
    }
    return { drafted: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results };
  }
  async verify(id) {
    const { pkg, state, browser } = await this.context(id);
    const report = await browser.waitFor(async () => {
      const r = await browser.inspect(); assertMatch(compare(pkg, r, state)); return r.saved && r;
    }, 'Medium to show Saved', 20000);
    const tab = await browser.newTab(state.url);
    let persisted;
    try {
      await browser.waitEditor();
      // Loading images on a new tab can finish after the text becomes editable.
      persisted = await browser.waitFor(async () => {
        const r = await browser.inspect();
        if (r.saveError) throw new WorkflowError('SAVE_ERROR', 'Medium reports a save error in the reopened draft.');
        return compare(pkg, r, state).ok && r;
      }, 'the saved draft to match the local article', 30000);
      if (fingerprint(report) !== fingerprint(persisted)) throw new WorkflowError('PERSISTENCE_MISMATCH', 'The saved draft differs from the working editor.');
    } finally { await browser.closeTab(tab.targetId); await browser.focus(state.targetId); }
    // A human can edit the working tab during verification.
    const current = await browser.inspect();
    assertMatch(compare(pkg, current, state));
    if (fingerprint(current) !== fingerprint(persisted) || !current.saved) throw new WorkflowError('DRAFT_CHANGED', 'The working draft changed during verification. Run verification again.');
    state.receipt = { token: randomUUID(), at: Date.now(), hash: pkg.hash, fingerprint: fingerprint(current) };
    state.phase = 'verified'; await saveJournal(state);
    await writeJson(join(folder(id), 'verification.json'), { at: new Date().toISOString(), persisted, validation: compare(pkg, persisted, state) });
    return { package_id: id, url: state.url, saved_and_reopened: true, images: pkg.images.length, code_blocks: pkg.codes.length, verification_receipt: state.receipt.token };
  }
  async disconnectShared() { await this.browserFactory(SHARED_SESSION).disconnect(); }
  async disconnect(id) {
    const state = await journal(id);
    await this.disconnectShared();
    return { disconnected: true, chrome_closed: false };
  }
  async publish(id, receipt, notifySubscribers = false) {
    // Gate before browser access, then again against the current editor.
    const savedState = await journal(id);
    if (savedState.phase === 'published') return { already_published: true, url: savedState.publicUrl };
    if (savedState.publishAttempt) throw new WorkflowError('PUBLISH_ALREADY_ATTEMPTED', 'A publish attempt is already recorded. Inspect its result instead of retrying.');
    if (!savedState.receipt || savedState.receipt.token !== receipt || Date.now() - savedState.receipt.at > 900000) throw new WorkflowError('VERIFICATION_REQUIRED', 'Run medium_verify_draft before publishing.');
    const { pkg, state, browser } = await this.context(id);
    assertPublishAllowed(pkg, state, await browser.inspect(), receipt);
    await browser.command(['click', 'button[data-action="show-prepublish"]']);
    await browser.waitFor(async () => {
      const snapshot = await browser.command(['snapshot', '-i']);
      return Object.values(snapshot.refs || {}).some(r => r.role === 'heading' && r.name === 'Story preview');
    }, 'the publication settings page');
    const submissionUrl = await browser.evaluate(() => location.href);
    if (!submissionUrl.startsWith(state.url.replace('/edit', '/submission'))) throw new WorkflowError('WRONG_SUBMISSION', 'Unexpected publication settings URL.');
    for (const tag of pkg.tags) {
      await browser.command(['fill', await browser.topicInputRef(), tag]);
      const option = await browser.waitFor(async () => {
        const snapshot = await browser.command(['snapshot', '-i']);
        const match = Object.entries(snapshot.refs || {}).find(([, r]) => ['option', 'button'].includes(r.role) && (r.name.toLowerCase() === tag.toLowerCase() || r.name.toLowerCase().startsWith(`${tag.toLowerCase()} (`)));
        return match && `@${match[0]}`;
      }, `the ${tag} topic`, 10000);
      await browser.command(['click', option]);
    }
    const snapshot = await browser.command(['snapshot', '-i']);
    const notify = Object.entries(snapshot.refs || {}).filter(([, r]) => r.role === 'checkbox' && r.name.startsWith('Notify your subscribers'));
    if (notify.length !== 1) throw new WorkflowError('UI_CHANGED', 'Could not determine the subscriber notification setting.');
    await browser.command([notifySubscribers ? 'check' : 'uncheck', `@${notify[0][0]}`]);
    // Verify the saved body once more in a separate tab; the submission view is not evidence.
    const verificationTab = await browser.newTab(state.url);
    try {
      await browser.waitEditor();
      await browser.waitFor(async () => {
        const r = await browser.inspect();
        if (!compare(pkg, r, state).ok) return false;
        if (fingerprint(r) !== state.receipt.fingerprint) throw new WorkflowError('DRAFT_CHANGED', 'The story changed after verification.');
        return true;
      }, 'the final saved article check');
    } finally { await browser.closeTab(verificationTab.targetId); await browser.focus(state.targetId); }
    const finalRef = await browser.ref('button', 'Publish');
    state.publishAttempt = { at: new Date().toISOString(), url: submissionUrl, status: 'started' };
    state.phase = 'publishing'; await saveJournal(state);
    try {
      await browser.command(['click', finalRef]);
      const publicReport = await browser.waitFor(async () => {
        const report = await browser.inspect();
        return !report.editor && !report.url.includes('/submission') && report.url.includes(idFromUrl(state.url)) && report;
      }, 'the published article', 30000);
      const publicTab = await browser.newTab(publicReport.url);
      try {
        await browser.waitFor(async () => {
          await browser.evaluate(() => { document.querySelectorAll('article img').forEach(img => { img.loading = 'eager'; }); });
          const report = await browser.inspect();
          return compare(pkg, report, state, { publicPage: true }).ok && report;
        }, 'the published text, code, and images', 30000);
      } finally { await browser.closeTab(publicTab.targetId); await browser.focus(state.targetId); }
      state.phase = 'published'; state.publicUrl = publicReport.url; state.publishAttempt.status = 'verified';
      await saveJournal(state);
      return { published: true, url: state.publicUrl, verified: true };
    } catch (error) {
      state.phase = 'publish_uncertain'; state.publishAttempt.status = 'uncertain';
      state.publishAttempt.message = error.message; await saveJournal(state);
      throw new WorkflowError('PUBLISH_UNCERTAIN', 'The publish action may have succeeded, but its result could not be fully verified.', 'Inspect the existing story and journal. Do not publish it again automatically.');
    }
  }
}

function idFromUrl(url) { return new URL(url).pathname.split('/')[2]; }
