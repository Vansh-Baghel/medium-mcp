# Agent instructions for publishing Medium articles

This file is the canonical runbook for an agent using the local `medium-publisher` MCP server. Use it together with the tool descriptions exposed by `src/server.js`. Do not use Medium's private HTTP API, copy cookies, or launch a second Chrome profile. The workflow attaches Agent Browser to the user's existing signed-in Chrome session.

## Required browser setup

Before any browser command:

1. Load the Agent Browser skill from `/Users/vansh/.codex/skills/agent-browser/SKILL.md`.
2. Run `agent-browser skills get core`.
3. Use a unique named session for this article, normally `medium-publisher-<package_id>`.
4. Keep all browser work in that named session. Do not use the unnamed shared session.
5. Close the named session with `medium_disconnect` after the draft or publication work finishes. This disconnects Agent Browser and leaves the user's Chrome open.

The user must already be signed in to Medium in the Chrome profile Agent Browser attaches to. Never ask for or copy the user's Medium cookies or password.

If the `medium-publisher` MCP server is not registered in the current Codex session, register the local stdio server once:

```sh
codex mcp add medium-publisher --env AGENT_BROWSER_BIN=/opt/homebrew/bin/agent-browser -- /opt/homebrew/bin/node /Users/vansh/Desktop/medium-publisher-mcp/src/server.js
```

Use the exposed MCP tools in preference to shelling out to the fallback CLI. The fallback is available from the project directory with `node src/cli.js list` or `node src/cli.js <tool> /absolute/path/arguments.json` when a chat predates the MCP registration.

## Article preparation

Prepare a local Markdown file and any original local image files before calling the MCP tools.

Skip image alt text unless the user explicitly asks for it. Do not generate, add, or edit image alt text by default. If the MCP validator or publishing workflow requires alt text, use Agent Browser directly for the affected steps rather than adding alt text to satisfy the tool. The alt-text requirements described below apply only when the user explicitly requests alt text.

Supported Markdown is paragraphs, headings, emphasis, inline code, links, ordered lists, unordered lists, fenced code blocks, and standalone local images. Do not use Markdown tables, block quotes, nested lists, horizontal rules, raw HTML blocks, remote image URLs, or images embedded inside paragraphs or lists. A standalone image must look like this:

```md
![](assets/diagram.png)
```

The MCP package validator currently requires every image to have descriptive alt text from 1 to 500 characters, even though Medium's visible editor treats alt text as optional. This is a tooling limitation, not permission to override the user's preference; use the Agent Browser fallback for images without alt text. Keep images local and use PNG, JPEG, GIF, or WebP files. The package validator copies and hashes the images, so do not modify them after preparation.

Use exactly five relevant Medium topics for every article. The normal five for the PostgreSQL series are:

```json
["PostgreSQL", "System Design", "Databases", "Backend Development", "Scalability"]
```

Choose a different relevant five when the article's subject requires it, but always fill all five topic slots and verify all five after saving.

Avoid em dashes in article prose. Use commas, parentheses, colons, or separate sentences.

## MCP publishing sequence

### 1. Prepare an immutable package

Call `medium_prepare` with an absolute Markdown path, title, and five topics:

```json
{
  "title": "How to Scale PostgreSQL Reads and Writes",
  "markdown_path": "/absolute/path/article.md",
  "tags": ["PostgreSQL", "System Design", "Databases", "Backend Development", "Scalability"]
}
```

Record the returned `package_id`. The package contains the parsed blocks, copied image assets, code blocks, a preview, and a content hash under `~/.local/share/medium-publisher-mcp/` unless `MEDIUM_PUBLISHER_STATE` overrides that directory.

Before opening Chrome, inspect the generated preview when the article contains images or code. Confirm that the title, image order, code indentation, links, and final paragraph are present.

### 2. Create or reuse one Medium draft

Call `medium_create_draft` with the `package_id`.

This creates one empty Medium draft using the existing Chrome login, or returns the journaled draft if creation already started. It must not create a second draft on retry. Record the returned edit URL and session state.

If the tool reports a timeout during creation, call `medium_status` and inspect the open tabs before retrying. If a draft edit URL exists, call `medium_resume_draft` with that exact URL. Never call `medium_create_draft` again blindly after an uncertain result.

### 3. Write the article incrementally

Call `medium_write_next_block` repeatedly with the same `package_id` until its result reports zero remaining blocks or `content_complete`.

The first call pastes the prose into the empty editor. Later calls perform exactly one mutation at a time: either one native Medium code block or one uploaded image with its alt text. The workflow journals progress before each external mutation and checks the result afterward.

After each call:

- Read the returned `remaining` count.
- If the call fails, call `medium_status` and `medium_inspect_draft` before doing anything else.
- Do not repeat an image upload or code insertion when the result is uncertain. Inspect the draft first.
- If the browser session restarted, call `medium_resume_draft` with the journaled edit URL, then continue.

Medium UI details that matter:

- Native code blocks must be inserted through Medium's code-block control. Pasting code into a normal paragraph is not equivalent and will fail verification.
- Wait for the inline add menu to finish opening before clicking the native code-block control. Medium animates those controls.
- If the image alt-text dialog is covered by Medium's sticky toolbar, scroll the target image near the top of the viewport before opening the dialog. The MCP workflow still requires the alt text to match the local package.
- Do not select the entire editor or replace the full story after content has been pasted. That can duplicate blocks and invalidate the journal.

### 4. Verify saved persistence

Call `medium_verify_draft` only after all blocks are complete.

Verification requires all of the following:

- The title and prose match the package.
- Lists and links match.
- Native code blocks match byte-for-byte, including indentation and blank lines.
- Every image is loaded from HTTPS, has dimensions, and matches the uploaded image identity and package alt text.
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
  "verification_receipt": "<receipt from medium_verify_draft>",
  "notify_subscribers": false
}
```

The publication workflow rechecks the saved article in a separate tab, opens Medium's publication settings, adds all five topics, leaves subscriber notifications off unless explicitly requested, and clicks Publish once. It then opens the public URL and verifies the published text, code, and images.

If publication returns an uncertain result, treat the story as possibly published. Call `medium_status` and inspect the existing story or public URL. Never click Publish a second time automatically.

### 6. Disconnect

Call `medium_disconnect` with the `package_id` after the final verification or after recovering an uncertain operation. This closes the named Agent Browser session without closing the user's Chrome.

## Updating topics on an existing published story

When the user gives an existing Medium settings URL, such as `https://medium.com/p/<id>/settings`, use a separate named Agent Browser session and follow this sequence:

1. Open the exact settings URL in the signed-in Chrome session.
2. Take a fresh `agent-browser snapshot -i` and find the `Reader Interests` topic controls.
3. Keep existing relevant topics. Use `Add a topic...` or `Add more topics...` to add missing topics one at a time.
4. After each selection, take a fresh snapshot because Medium changes the combobox label and element references.
5. Reload the settings page and verify exactly five `Remove <topic>` controls are present.
6. Close the named session when verification is complete.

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

From `/Users/vansh/Desktop/medium-publisher-mcp`:

```sh
npm ci --ignore-scripts
npm test
node src/cli.js list
node src/cli.js medium_prepare /absolute/path/arguments.json
```

The optional `node test/live-smoke.js` creates and verifies an unpublished test draft only. It never calls `medium_publish`.
