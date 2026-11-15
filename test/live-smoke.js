// Opt-in only: creates an UNPUBLISHED test draft in the existing Chrome account.
// It never calls medium_publish. Re-running resumes the same test package.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const client = new Client({ name: 'medium-live-draft-check', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('src/server.js', root))], stderr: 'inherit' }));
let id;
async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
  const data = JSON.parse(response.content[0].text);
  console.log(JSON.stringify({ tool: name, result: data }));
  if (response.isError) throw Error(`${data.code}: ${data.message}`);
  return data;
}
try {
  const prepared = await call('medium_prepare', { title: 'Medium MCP automated verification — do not publish', markdown_path: fileURLToPath(new URL('examples/smoke.md', root)), tags: ['Python'] });
  id = prepared.package_id;
  await call('medium_create_draft', { package_id: id });
  for (let i = 0; i < 12; i++) {
    const progress = await call('medium_write_next_block', { package_id: id });
    if (progress.remaining === 0 || progress.phase === 'content_complete') break;
  }
  const verification = await call('medium_verify_draft', { package_id: id });
  await writeFile(new URL('live-verification.json', root), JSON.stringify({ checkedAt: new Date().toISOString(), ...verification, published: false }, null, 2));
} finally {
  if (id) await call('medium_disconnect', { package_id: id }).catch(error => console.error(error.message));
  await client.close();
}
