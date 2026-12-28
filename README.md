# medium-mcp

![An AI agent filling a Medium draft with text, a native code block and images, then verifying it](docs/demo.gif)

An MCP server that lets an AI agent (Claude Code, Codex, Claude Desktop, Cursor, and other MCP clients) turn a local Markdown file into a real Medium draft, verify it, and publish it when you say so.

Medium stopped issuing API integration tokens, so this server drives the Medium editor in **your own signed-in Chrome** through [Agent Browser](https://github.com/vercel-labs/agent-browser). It never asks for your password, never copies cookies, and never touches Medium's private HTTP endpoints.

## Why it exists

Pasting an article into Medium by hand is slow and fragile. Code blocks lose indentation, images need uploading one by one, and it is easy to publish a half-saved draft. This server handles all of that and checks its own work:

- **Native code blocks** with whitespace preserved byte for byte
- **Image uploads** (PNG, JPEG, GIF, WebP) from local files or `https://` links, inserted in the right place
- **Up to five Medium topics** set from the tool call
- **Persistence verification**: the draft is reopened in a separate tab and compared with your source before publishing is allowed
- **No duplicates**: every step is journaled, so retries resume instead of creating a second draft, uploading an image twice, or publishing twice
- **Publishing requires explicit intent** (`publish: true`) plus a fresh verification receipt; subscriber emails are off by default

## Requirements

- Node.js 22 or newer
- [Agent Browser](https://github.com/vercel-labs/agent-browser) installed (`npm i -g agent-browser`)
- Google Chrome, already signed in to Medium, with remote debugging enabled so Agent Browser can attach to it

Check that Agent Browser can see your Chrome before going further:

```sh
agent-browser --auto-connect tab list
```

If it lists your open tabs, you are ready. If not, run `agent-browser doctor`.

## Install

```sh
git clone https://github.com/Vansh-Baghel/medium-mcp.git
cd medium-mcp
npm ci --ignore-scripts
npm test
```

## Add it to your MCP client

Replace `/absolute/path/to/medium-mcp` with where you cloned the repo. Set `AGENT_BROWSER_BIN` only if `agent-browser` is not on the `PATH` your client sees (find it with `which agent-browser`).

**Claude Code**

```sh
claude mcp add medium-publisher -- node /absolute/path/to/medium-mcp/src/server.js
```

**Codex CLI**

```sh
codex mcp add medium-publisher -- node /absolute/path/to/medium-mcp/src/server.js
```

**Claude Desktop, Cursor, and other JSON-configured clients**

```json
{
  "mcpServers": {
    "medium-publisher": {
      "command": "node",
      "args": ["/absolute/path/to/medium-mcp/src/server.js"],
      "env": { "AGENT_BROWSER_BIN": "/opt/homebrew/bin/agent-browser" }
    }
  }
}
```

## Usage

Write your article as Markdown next to its images, then ask your agent something like:

```text
Use medium-publisher to turn ./post/article.md into a Medium draft titled
"Understanding Database Indexes" with the topics PostgreSQL, Databases,
System Design, Backend Development, and Scalability. Verify it, but don't publish.
```

The agent makes one call, `medium_draft_article`, which runs the whole pipeline:

1. Validates the Markdown and images and builds an immutable package. No browser access yet.
2. Opens one new draft in your Chrome, or reuses the draft already started for this article.
3. Pastes the text, then inserts every code block and image in place.
4. Waits for Medium's "Saved" state, reopens the draft in a second tab, and compares it with your Markdown. A match returns a receipt valid for 15 minutes.
5. Opens the draft's publish settings, adds your topics, and unchecks "Notify your subscribers". Medium keeps both on the draft, so you can review it and click Publish yourself, with nothing left to set up.

A typical article takes well under a minute. If anything fails, calling it again with the same article resumes the same draft. `medium_publish` runs only when you ask, with that receipt.

For several articles, the agent calls `medium_draft_articles` with the whole list. It drafts them one after another over a single Chrome connection, so Chrome asks for remote-debugging permission at most once, and one failed article does not stop the others. All work shares one Agent Browser session, `medium-publisher`, which stays attached between articles until the MCP server stops or `medium_disconnect` is called.

The individual steps (`medium_prepare`, `medium_create_draft`, `medium_write_next_block`, `medium_verify_draft`, `medium_disconnect`) are still exposed for debugging, and `medium_status`, `medium_inspect_draft`, and `medium_resume_draft` help recover after an interruption, such as a closed tab or a restarted browser.

## Writing Markdown it accepts

Supported: paragraphs, `##` to `####` headings, bold, italics, inline code, links, flat ordered and unordered lists, fenced code blocks, and images that sit alone in their own paragraph:

```md
![Request flow through the cache](images/cache-flow.png)
```

Alt text is optional, so `![](images/cache-flow.png)` works too.

Web images work the same way: `![Request flow](https://example.com/cache-flow.png)`. The image is downloaded while the article is prepared, then uploaded to Medium like a local file. Links must be public `https://` addresses that need no login, and each image can be up to 20 MB.

Not supported: tables, block quotes, nested lists, horizontal rules, raw HTML, and images inside paragraphs or lists. The title is passed separately, so the body should not start with a `#` heading. Unsupported content fails during preparation instead of being silently dropped. That includes other image styles, such as HTML `<img>` tags, Obsidian `![[image.png]]` embeds and bare image URLs.

## Agent skill (optional)

The repo ships a ready-made skill in [skills/medium-publisher](skills/medium-publisher/SKILL.md) that teaches agents the safe workflow: resume instead of restarting, never retry a publish blindly, and stop after verification unless you asked to publish. Copy it into your agent's skills folder:

```sh
cp -r skills/medium-publisher ~/.claude/skills/   # Claude Code
cp -r skills/medium-publisher ~/.codex/skills/    # Codex
```

Personal writing rules (preferred topics, style) can go in an `AGENTS.local.md` file in the repo root. It is gitignored, and the runbook tells agents to read it.

## Tools

| Tool | What it does |
| --- | --- |
| `medium_draft_article` | **Main tool.** Markdown to verified, ready-to-publish draft (topics set) in one call |
| `medium_draft_articles` | The same for a list of articles, one after another |
| `medium_prepare` | Validate Markdown and images, build the package |
| `medium_create_draft` | Create one empty draft, or reuse the one already journaled |
| `medium_write_next_block` | Insert the text, then one code block or image per call, or everything plus verification with `all: true` |
| `medium_inspect_draft` | Compare the open draft with the package |
| `medium_verify_draft` | Confirm the saved draft matches and issue a publish receipt |
| `medium_publish` | Publish with a valid receipt and `publish: true` |
| `medium_resume_draft` | Reconnect to an existing draft after a restart |
| `medium_status` | Show local progress and the draft URL |
| `medium_disconnect` | Detach the browser now (otherwise it detaches when the MCP server stops) |

Full tool contracts are in [CONTRACT.md](CONTRACT.md). The step-by-step runbook agents follow, including error recovery, is in [AGENTS.md](AGENTS.md).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_BROWSER_BIN` | `agent-browser` | Path to the Agent Browser binary |
| `MEDIUM_PUBLISHER_STATE` | `~/.local/share/medium-publisher-mcp` | Where packages and journals are stored |
| `MEDIUM_PUBLISHER_SESSION` | `medium-publisher` | Agent Browser session shared by all articles |

## Without an MCP client

A small CLI calls the same tools directly:

```sh
node src/cli.js list
node src/cli.js medium_prepare /absolute/path/arguments.json
```

`node test/live-smoke.js` creates and verifies an unpublished test draft in your account. It never publishes.

## Limitations

This automates Medium's web editor, so a Medium UI change can break it until the selectors are updated. When the server sees something unexpected it stops with a clear error code (for example `UI_CHANGED` or `UPLOAD_UNCERTAIN`) rather than guessing. It is an unofficial tool, not affiliated with Medium; use it on your own account and within Medium's terms.

## Contributing

Issues and pull requests are welcome, especially fixes for Medium editor changes. Please run `npm test` before opening a PR.

## License

MIT, see [LICENSE](LICENSE).
