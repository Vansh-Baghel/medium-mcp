# Medium publisher tool contract

This is a local stdio MCP. It uses Agent Browser to attach to the existing Chrome login. It does not use Medium's private HTTP endpoints, copy cookies, or launch a separate profile.

- `medium_draft_article`: Run `medium_prepare`, `medium_create_draft`, `medium_write_next_block` (all blocks) and `medium_verify_draft` in one call, then add the package topics and uncheck subscriber notification on the draft's publish settings page (Medium keeps both on the draft). Topics that are already set are left alone. Returns the package ID, draft URL and verification receipt. Never publishes. Repeating the call with the same article resumes the same draft, because the package ID is a hash of the article.
- `medium_prepare`: Read a local Markdown file and local PNG, JPEG, GIF, or WebP images. Alt text is optional (at most 500 characters). Produce an immutable local article package and content hash. No browser changes.
- `medium_create_draft`: Create one empty draft for a prepared package or return its journaled draft. Record progress before each external mutation. A retry must not create a second draft.
- `medium_write_next_block`: Paste the initial text, then insert one native code block or upload one image (with its alt text, if any) per call. Progress is journaled. Repeat until all blocks are complete, or pass `all: true` to insert every remaining block and then verify the saved draft in the same call, returning the verification receipt. Interrupted uploads with ambiguous outcomes stop instead of inserting duplicates.
- `medium_resume_draft`: Reconnect to the package's already-open draft after a browser restart; compare content before continuing.
- `medium_inspect_draft`: Report the current text, code, image loading and alt text, placeholders, and Medium save errors. Never infer persistence from loaded images.
- `medium_verify_draft`: Compare the draft with its package, wait for Medium's Saved indicator, then open a separate editor tab to verify server persistence without reloading the working tab. Only an exact match earns a verification receipt.
- `medium_publish`: Require explicit caller intent (`publish: true`) and an unexpired verification receipt. Recheck content and saved state before opening publication settings, and recheck persisted content before the final Publish click. Subscriber email defaults off. Record the attempt before the final click, then confirm only that Medium moved to the published story page; the content is not checked again after publishing. An ambiguous result is recorded and must not be automatically retried.
- `medium_status`: Report the local package and operation state. No browser changes.
- `medium_draft_articles`: Run `medium_draft_article` for a list of articles sequentially in one call over one browser connection. Each article's result or error is reported; a failure does not stop the rest.
- `medium_disconnect`: Detach the shared Agent Browser session without closing the user's Chrome. Optional; the session detaches when the MCP server stops.

All tools share one Agent Browser session (`medium-publisher` by default), so Chrome's remote-debugging permission is requested at most once while it stays attached.

All tools return JSON inside MCP text content. Failures set `isError: true` and return an error code, a human-readable message, and recovery advice when available. Browser operations are serialized. No arbitrary JavaScript execution or generic destructive editor tool is exposed.

Supported Markdown includes paragraphs, headings, emphasis, inline code, links, ordered and unordered lists, fenced code, and standalone images. Images are local files or public `https://` links, which are downloaded during preparation without cookies; links to private network addresses are refused. Unsupported layouts fail preparation instead of silently losing content. Code is compared with whitespace preserved; prose is compared with whitespace normalized. Images are compared in order with dimensions, loading, server image identity, and alt text.

Publishing a new blog is a separate operation from preparing a draft. Authorization to build or test this tool does not publish a story.
