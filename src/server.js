import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { prepare } from './prepare.js';
import { Workflow } from './workflow.js';
import { exclusive } from './core.js';

export function createServer(workflow = new Workflow()) {
  const server = new McpServer({ name: 'medium-publisher', version: '1.0.0' });
  const id = z.string().regex(/^[a-f0-9]{24}$/).describe('package_id returned by medium_prepare');
  const register = (name, description, inputSchema, action, { readOnly = false, external = true } = {}) => {
    server.registerTool(name, { description, inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: !['medium_publish', 'medium_write_next_block'].includes(name), openWorldHint: external } },
    async args => {
      try { const value = await exclusive(() => action(args)); return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
      catch (error) { return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: error.code || 'OPERATION_FAILED', message: error.message, recovery: error.recovery }) }] }; }
    });
  };
  register('medium_prepare', 'Prepare a local Markdown article with its images (local files or https links, which are downloaded); validate them and create an immutable package. No Chrome access.', {
    title: z.string().trim().min(1).max(200), markdown_path: z.string().min(1), tags: z.array(z.string().trim().min(1).max(25)).max(5).default([])
  }, args => prepare(args));
  register('medium_draft_article', 'Main tool. Turn a local Markdown article into a verified Medium draft in one call: validate, create (or reuse) the draft in the existing Chrome login, insert all text, code blocks and images, then reopen the saved draft and verify it, and finally add the topics and turn off subscriber emails on the draft\'s publish settings so the user can review and publish it by hand. Returns package_id, draft url and verification_receipt for medium_publish. Never publishes. Calling it again with the same article resumes the same draft. For several articles, use medium_draft_articles.', {
    title: z.string().trim().min(1).max(200), markdown_path: z.string().min(1), tags: z.array(z.string().trim().min(1).max(25)).max(5).default([])
  }, args => workflow.draftArticle(args));
  register('medium_draft_articles', 'Run medium_draft_article for several articles, one after another, in one call over the same Chrome connection (one permission prompt at most). Use this instead of parallel calls, which the server rejects as BUSY. A failed article is reported and the rest still run. Returns each article\'s package_id, draft url and verification_receipt. Never publishes.', {
    articles: z.array(z.object({ title: z.string().trim().min(1).max(200), markdown_path: z.string().min(1), tags: z.array(z.string().trim().min(1).max(25)).max(5).default([]) })).min(1).max(20)
  }, args => workflow.draftArticles(args.articles));
  register('medium_create_draft', 'Create one empty draft using the existing Chrome login, or reuse the package’s journaled draft. Never publish. Continue with medium_write_next_block.', { package_id: id }, a => workflow.create(a.package_id));
  register('medium_write_next_block', 'Resume article insertion: paste text into the empty draft, then insert one native code block or upload one image (with optional alt text) per call. Set all: true to insert everything and then verify the saved draft in this one call, returning the verification receipt; it stops at the first problem with progress journaled. Without all, call medium_verify_draft after the content is complete. Never replaces existing prose.', {
    package_id: id, all: z.boolean().default(false).describe('Insert every remaining block, then verify the saved draft, in one call')
  }, a => a.all ? workflow.advanceAll(a.package_id) : workflow.advance(a.package_id));
  register('medium_resume_draft', 'Explicitly reconnect a package to its already-open draft after browser restart or uncertain draft creation. Validates content before resuming.', { package_id: id, draft_url: z.string().url() }, a => workflow.resume(a.package_id, a.draft_url));
  register('medium_inspect_draft', 'Read the working draft and compare text, code indentation, image loading and alt text with the prepared package. Does not prove saving.', { package_id: id }, a => workflow.inspect(a.package_id), { readOnly: true });
  register('medium_verify_draft', 'Require matching text, native code, all uploaded images, alt text, no markers or save errors; reopen in a separate tab and compare saved content. Returns a receipt valid for 15 minutes.', { package_id: id }, a => workflow.verify(a.package_id), { readOnly: true });
  register('medium_publish', 'Publish only when the user has requested publication. Requires a recent verification receipt and another saved-content check. Stops on ambiguous outcomes to prevent duplicate publishing. Subscriber email notifications default off.', {
    package_id: id, publish: z.literal(true), verification_receipt: z.string().uuid(), notify_subscribers: z.boolean().default(false)
  }, a => workflow.publish(a.package_id, a.verification_receipt, a.notify_subscribers));
  register('medium_status', 'Read local progress, saved draft URL, remaining operations, and publish result. No browser access.', { package_id: id }, a => workflow.status(a.package_id), { readOnly: true, external: false });
  register('medium_disconnect', 'Detach the shared Agent Browser session now. Optional: it detaches when the MCP server stops. Leaves the user’s Chrome and drafts open.', { package_id: id }, a => workflow.disconnect(a.package_id));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // Detach the shared browser session when the MCP client shuts the server down.
  const stop = async () => { await new Workflow().disconnectShared().catch(() => {}); await server.close(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
