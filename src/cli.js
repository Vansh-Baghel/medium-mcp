#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// A fallback for conversations opened before Codex loads the new MCP registration.
// Arguments are JSON on stdin or in a file, never interpolated into a shell command.
const name = process.argv[2];
if (!name) { console.error('Usage: node src/cli.js list | TOOL [arguments.json]; omit the file to read JSON on stdin.'); process.exit(1); }
const client = new Client({ name: 'medium-publisher-local-client', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('./server.js', import.meta.url))], stderr: 'inherit' });
await client.connect(transport);
try {
  if (name === 'list') console.log(JSON.stringify(await client.listTools(), null, 2));
  else {
    let input = '';
    if (process.argv[3]) input = await readFile(process.argv[3], 'utf8');
    else for await (const chunk of process.stdin) input += chunk;
    const response = await client.callTool({ name, arguments: JSON.parse(input || '{}') }, undefined, { timeout: 180000 });
    console.log(JSON.stringify(response, null, 2));
    if (response.isError) process.exitCode = 1;
  }
} finally { await client.close(); }
