// This function runs either in Agent Browser or against a local DOM fixture.
export function inspectDocument(doc = document) {
  const editor = doc.querySelector('.postArticle-content[contenteditable="true"]');
  const root = editor || doc.querySelector('article');
  const normalize = text => text.replace(/\s+/g, ' ').trim();
  const titleEl = root?.querySelector('.graf--title') || root?.querySelector('h1');
  const clean = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.codeBlockMenu-button,.defaultValue,[data-testid="code-block-language"]').forEach(e => e.remove());
    clone.querySelectorAll('br').forEach(e => e.replaceWith('\n'));
    return clone.textContent || '';
  };
  const blocks = [];
  for (const el of root?.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,figure') || []) {
    if (el === titleEl || el.parentElement?.closest('pre,figure,li')) continue;
    const name = el.getAttribute('name');
    if (el.tagName === 'FIGURE') {
      const img = el.querySelector('img');
      if (!img) { blocks.push({ kind: 'unsupported', name }); continue; }
      const src = img.getAttribute('src') || '';
      let imageId = img.getAttribute('data-image-id') || '';
      try { if (!imageId) imageId = new URL(src).pathname.split('/').at(-1); } catch {}
      blocks.push({ kind: 'image', name, src, imageId, alt: img.getAttribute('alt') || '', complete: img.complete === true, width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
    } else if (el.tagName === 'PRE') {
      const content = el.querySelector('.pre--content') || el;
      blocks.push({ kind: 'code', name, text: clean(content).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n$/, '') });
    } else {
      const text = normalize(clean(el));
      if (!text) continue;
      blocks.push({ kind: el.tagName === 'LI' ? 'list-item' : /^H/.test(el.tagName) ? 'heading' : 'paragraph', name, text,
        ...(el.tagName === 'LI' ? { ordered: el.parentElement.tagName === 'OL' } : {}),
        links: [...el.querySelectorAll('a')].map(a => ({ text: normalize(a.textContent), href: a.getAttribute('href') })) });
    }
  }
  const bodyText = doc.body?.innerText || doc.body?.textContent || '';
  const saveError = /Something is wrong and we cannot save your story|unable to save|could not save|error saving|couldn't save/i.test(bodyText);
  const saved = [...doc.querySelectorAll('span,div')].some(e => e.children.length === 0 && /^(Saved|All changes saved)$/.test(e.textContent?.trim()));
  return { url: doc.location?.href || '', editor: !!editor, title: titleEl ? normalize(clean(titleEl)) : '', blocks, saved, saveError,
    blocked: /Sorry, you have been blocked|Checking your browser|Verify you are human/i.test(bodyText),
    placeholders: blocks.filter(b => b.text?.includes('MEDIUM_SLOT_')).map(b => b.text) };
}
