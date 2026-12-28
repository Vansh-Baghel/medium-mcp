# Agent instructions for publishing Medium articles

This file is the canonical runbook for an agent using the local `medium-publisher` MCP server. Use it together with the tool descriptions exposed by `src/server.js`. Do not use Medium's private HTTP API, copy cookies, or launch a second Chrome profile. The workflow attaches Agent Browser to the user's existing signed-in Chrome session.

## Required browser setup

Before any browser command:

1. Load the installed Agent Browser skill if your agent has one.
2. Run `agent-browser skills get core`.
3. The MCP uses one Agent Browser session, `medium-publisher`, for every article, so Chrome asks for remote-debugging permission at most once while it stays attached. Do not drive Medium from the unnamed shared session.
4. The session stays attached until the MCP server stops. Call `medium_disconnect` to detach immediately. Either way the user's Chrome and drafts stay open.

The user must already be signed in to Medium in the Chrome profile Agent Browser attaches to. Never ask for or copy the user's Medium cookies or password.

If the `medium-publisher` MCP server is not registered in the current Codex session, register the local stdio server once:

```sh
codex mcp add medium-publisher -- node /absolute/path/to/medium-mcp/src/server.js
```

Use the exposed MCP tools in preference to shelling out to the fallback CLI. The fallback is available from the project directory with `node src/cli.js list` or `node src/cli.js <tool> /absolute/path/arguments.json` when a chat predates the MCP registration.

## Article preparation

Prepare a local Markdown file and any original local image files before calling the MCP tools.

Alt text is optional. Follow the user's preference: add it when they want it, and leave `![](path)` empty otherwise. When present it must be at most 500 characters.

Supported Markdown is paragraphs, headings, emphasis, inline code, links, ordered lists, unordered lists, fenced code blocks, and standalone images, either local files or public `https://` links. Do not use Markdown tables, block quotes, nested lists, horizontal rules, raw HTML blocks, or images embedded inside paragraphs or lists. A standalone image must look like this:

```md
![](assets/diagram.png)
```

Keep images local and use PNG, JPEG, GIF, or WebP files. The package validator copies and hashes the images, so do not modify them after preparation.

## Readable images and diagrams

Medium shows inline images at roughly 680 to 800 pixels wide on desktop and narrower on phones. Design text-bearing images for that size, with balanced typography: readable, but not oversized.

- Build each diagram on a canvas about 900 CSS pixels wide and export it at 2x device scale (about 1800 pixels wide) as PNG. Avoid JPEG for text-heavy images.
- Size text in proportion to the diagram. On a 900 pixel canvas, a good starting point is a title around 26 to 30 px, main box labels around 18 to 22 px, and secondary notes around 15 to 17 px. These are guidelines, not fixed minimums. Do not inflate labels to 36 to 40 px, and avoid text much below 14 px.
- Use a clean sans-serif font (Inter, the system UI font, or Arial) in regular or medium weight with strong contrast. Make sure fonts have loaded before export.
- Keep words in images short: a heading and a few words per box. Put explanations in the article prose.
- Prefer stacked or two-column layouts over four or more narrow side-by-side columns.
- If an image looks blurry, check export scale, font rendering, and compression before enlarging text.
- Preview each image at about 700 pixels wide and at phone width (about 390 pixels) before preparing the package.

Medium allows up to five topics per story. Filling all five usually helps discovery, for example:

```json
["PostgreSQL", "System Design", "Databases", "Backend Development", "Scalability"]
```

Choose topics that match the article and verify them after saving.

If an `AGENTS.local.md` file exists next to this one, read it too. It holds the local user's personal writing preferences and is not committed.

## MCP publishing sequence

Normal path: call `medium_draft_article` once with `title`, an absolute `markdown_path`, and the topics as `tags`. It prepares, creates or reuses the draft, inserts all content, verifies the saved draft, then adds the topics and unchecks "Notify your subscribers" on the draft's publish settings page. Medium keeps both on the draft, so the user can review it and click Publish with nothing else to set. It returns `package_id`, the draft `url`, and the `verification_receipt`. If it fails, call it again with the same article to resume; if only the final check failed, call `medium_verify_draft`. Then call `medium_publish` only if the user asked to publish.

For several articles, call `medium_draft_articles` once with the list. Never call the drafting tools in parallel: the server runs one operation at a time and rejects overlaps as `BUSY`. Receipts expire after 15 minutes, so re-run `medium_verify_draft` before publishing an article drafted earlier in a long batch.

The numbered steps below are the same pipeline split into individual tools. Use them for recovery or debugging.

### 1. Prepare an immutable package

Call `medium_prepare` with an absolute Markdown path, title, and five topics:

```json
{
  "title": "How to Scale PostgreSQL Reads and Writes",
  "markdown_path": "/absolute/path/article.md",
  "tags": ["PostgreSQL", "System Design", "Databases", "Backend Development", "Scalability"]
}
```

Record the returned `package_id`. The package contains the parsed blocks, copied image assets, code blocks, and a content hash under `~/.local/share/medium-publisher-mcp/` unless `MEDIUM_PUBLISHER_STATE` overrides that directory.

### 2. Create or reuse one Medium draft

Call `medium_create_draft` with the `package_id`.

This creates one empty Medium draft using the existing Chrome login, or returns the journaled draft if creation already started. It must not create a second draft on retry. Record the returned edit URL and session state.

If the tool reports a timeout during creation, call `medium_status` and inspect the open tabs before retrying. If a draft edit URL exists, call `medium_resume_draft` with that exact URL. Never call `medium_create_draft` again blindly after an uncertain result.

### 3. Write the article incrementally

Call `medium_write_next_block` with `all: true` to insert everything and verify the saved draft in one call; it returns the `verification_receipt`. It stops at the first problem with progress journaled; calling it again resumes. If only the final check fails, call `medium_verify_draft` instead of writing again. Without `all`, call it repeatedly until it reports `content_complete`.

The first call pastes the prose into the empty editor. Later calls perform exactly one mutation at a time: either one native Medium code block or one uploaded image with its alt text. The workflow journals progress before each external mutation and checks the result afterward.

After each call:

- Read the returned `remaining` count.
- If the call fails, call `medium_status` and `medium_inspect_draft` before doing anything else.
- Do not repeat an image upload or code insertion when the result is uncertain. Inspect the draft first.
- If the browser session restarted, call `medium_resume_draft` with the journaled edit URL, then continue.

Medium UI details that matter:

- Native code blocks must be inserted through Medium's code-block control. Pasting code into a normal paragraph is not equivalent and will fail verification.
- Wait for the inline add menu to finish opening before clicking the native code-block control. Medium animates those controls.
- If the image alt-text dialog is covered by Medium's sticky toolbar, scroll the target image near the top of the viewport before opening the dialog. When the package has alt text, the workflow requires it to match.
- Do not select the entire editor or replace the full story after content has been pasted. That can duplicate blocks and invalidate the journal.

### 4. Verify saved persistence

With `all: true`, verification already ran and returned the receipt. Otherwise call `medium_verify_draft` after all blocks are complete.

Verification requires all of the following:

- The title and prose match the package.
- Lists and links match.
- Native code blocks match byte-for-byte, including indentation and blank lines.
- Every image is loaded from HTTPS, has dimensions, and matches the uploaded image identity and any package alt text.
- No package markers remain.
- Medium shows Saved.
- A separate editor tab reopens the same saved content.

The tool returns a `verification_receipt` valid for 15 minutes. Treat the receipt as required for publication. If verification fails, inspect the exact mismatch and fix the draft through the incremental workflow. Do not publish a partially verified draft.

### 5. Publish only after explicit publication intent

Creating or verifying a draft does not authorize publication. Call `medium_publish` only after the user explicitly asks to publish and only with the fresh verification receipt:

```json
{
  "package_id": "<package_id>",
  "publish": true,
  "verification_receipt": "<receipt from medium_write_next_block (all: true) or medium_verify_draft>",
  "notify_subscribers": false
}
```

The publication workflow rechecks the saved article in a separate tab, opens Medium's publication settings, adds all five topics, leaves subscriber notifications off unless explicitly requested, and clicks Publish once. It then confirms only that Medium moved to the published story page. Everything was verified before the click, so the public article is not checked again.

If publication returns an uncertain result, treat the story as possibly published. Call `medium_status` and inspect the existing story or public URL. Never click Publish a second time automatically.

### 6. Disconnect

Optional. Call `medium_disconnect` to detach the shared Agent Browser session immediately; otherwise it detaches when the MCP server stops. This never closes the user's Chrome.

## Updating topics on an existing published story

When the user gives an existing Medium settings URL, such as `https://medium.com/p/<id>/settings`, use a separate named Agent Browser session and follow this sequence:

1. Open the exact settings URL in the signed-in Chrome session.
2. Take a fresh `agent-browser snapshot -i` and find the `Reader Interests` topic controls.
3. Keep existing relevant topics. Use `Add a topic...` or `Add more topics...` to add missing topics one at a time.
4. After each selection, take a fresh snapshot because Medium changes the combobox label and element references.
5. Reload the settings page and verify exactly five `Remove <topic>` controls are present.
6. Close the session when you are done. Do not rely on an idle timeout, because combined with `--auto-connect` it can leave the session attached to a headless browser.

Do not use the editor's story body workflow to change topics on an already published story. Do not delete an existing topic merely to make room unless the user asks for replacement.

## Recovery rules

Use these rules for common failures:

- `WAIT_FAILED`: inspect the draft and session. The preceding action may have completed.
- `CONTENT_MISMATCH`: inspect the draft. Do not overwrite the editor or paste the article again.
- `UPLOAD_UNCERTAIN`: inspect the target image before attempting anything else. A second upload can create a duplicate.
- `DRAFT_TAB_CLOSED` or `TAB_NOT_OPEN`: reopen the journaled edit URL in the same signed-in Chrome session, then call `medium_resume_draft`.
- `WRONG_PAGE`: return to the exact journaled Medium edit URL. Do not guess a different story URL.
- `PUBLISH_ALREADY_ATTEMPTED` or `PUBLISH_UNCERTAIN`: inspect the journal and existing story. Do not retry publication automatically.
- `UI_CHANGED`: take a fresh `agent-browser snapshot -i`, identify the current control, and stop if the control's meaning is ambiguous.

The local package journal is the source of truth for the current phase, draft URL, session, completed blocks, pending mutation, verification receipt, and publication result.

## Useful local commands

From the repository root:

```sh
npm ci --ignore-scripts
npm test
node src/cli.js list
node src/cli.js medium_prepare /absolute/path/arguments.json
```

The optional `node test/live-smoke.js` creates and verifies an unpublished test draft only. It never calls `medium_publish`.
