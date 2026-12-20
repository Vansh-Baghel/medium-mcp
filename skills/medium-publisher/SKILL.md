---
name: medium-publisher
description: Prepare, verify, and publish illustrated Medium blogs using the local medium-publisher MCP and the user's existing Chrome login. Use for requests to post a blog, create a Medium draft, or resume this publishing workflow.
---

# Medium Publisher

Use the registered `medium-publisher` MCP. It uses Agent Browser with the existing Chrome login. Load the installed agent-browser skill and run `agent-browser skills get core` before browser work.

## Write and publish

1. Keep the article in a local Markdown file with the title supplied separately. Use body headings starting at `##`, normal paragraphs, emphasis, inline code, links, simple lists, fenced code blocks, and standalone local image links (alt text optional, at most 500 characters). The MCP rejects layouts it cannot preserve. Do not use remote image URLs or raw HTML as an image upload shortcut.
2. Call `medium_draft_article` with `title`, `markdown_path`, and optional `tags` (up to five). This one call validates the article, creates the draft in the existing Chrome login, inserts the text, code blocks and images, reopens the saved draft and verifies it, then sets the topics and turns off subscriber emails on the draft's publish settings. The result is a draft the user can open, review and publish with one click. It returns `package_id`, the draft `url`, and a `verification_receipt` valid for 15 minutes. While it runs, the draft briefly shows temporary `MEDIUM_SLOT_...` markers that are replaced by code blocks and images; that is expected. If it fails, the error includes the `package_id`; calling it again with the same article resumes the same draft instead of creating a new one. If the error says all content was inserted but the final check failed, call `medium_verify_draft` instead.
3. If the user asked to publish this article, call `medium_publish` with `publish: true` and the returned `verification_receipt`. Existing authorization is sufficient; do not ask for redundant confirmation. A request to build this tool or create a draft is not authorization to publish. If the user says they will publish, stop after the draft is verified. Keep `notify_subscribers` false unless the user explicitly requests subscriber emails.
4. For several articles, call `medium_draft_articles` once with the list instead of making parallel calls (the server runs one operation at a time and rejects overlaps as `BUSY`). It drafts them one after another over the same Chrome connection and reports each result; a failed article does not stop the rest. Verification receipts expire after 15 minutes, so before publishing an older one, call `medium_verify_draft` for a fresh receipt.
5. All articles share one browser session, `medium-publisher`, so Chrome's remote-debugging permission is asked at most once per batch. The session stays attached between calls until the MCP server stops; `medium_disconnect` detaches it immediately. Chrome and the drafts stay open either way. The step-by-step tools (`medium_prepare`, `medium_create_draft`, `medium_write_next_block`, `medium_verify_draft`) remain available for recovery and debugging.

## Resume and failures

- Read `medium_status` before restarting an interrupted job. Reuse its package and draft. Do not create a new package just to evade an error.
- If the draft tab was closed, open the journaled URL through Agent Browser and call `medium_resume_draft` with that same URL. Resume validates the content; it does not rebuild an edited article.
- Save errors, unknown upload outcomes, content mismatches, and ambiguous publish attempts stop the operation. Report the specific failure and preserve the draft. Do not claim saved or published based only on editor visibility.
- `publish_uncertain` means publication may already have happened. Inspect that existing story before any further publish action. Never retry the final click blindly.
- This MCP creates and resumes its own drafts. It deliberately does not overwrite arbitrary existing articles or replace their whole bodies. For a narrowly requested repair to an existing article, preserve the text and use Agent Browser with a local backup and verification suited to that edit.
- Use the existing Chrome connection; do not create a separate browser profile, export cookies, or repeatedly ask the user to sign in. If Chrome denies remote debugging or Medium blocks access, report that concrete blocker.

## Fallback when this chat has not loaded the MCP yet

The CLI invokes the same server through the official MCP client. Use `node <path-to-medium-mcp>/src/cli.js TOOL /absolute/path/arguments.json`. For example, the preparation arguments file contains `{"title":"My blog","markdown_path":"/absolute/path/blog.md","tags":["Python"]}`. Tool results are MCP text content containing JSON. Check `isError` before continuing.

For input/output contracts and supported formats, read `CONTRACT.md` in the medium-mcp repository. Local packages, backups, journals, and verification reports live under `~/.local/share/medium-publisher-mcp/`. Do not expose browser cookies or unrelated tab contents in output.
