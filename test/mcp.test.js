import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('real stdio transport lists tools, rejects invalid publishing inputs and returns structured errors', async () => {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const state = await mkdtemp(join(tmpdir(), 'medium-stdio-test-'));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))], env: { ...process.env, MEDIUM_PUBLISHER_STATE: state }, stderr: 'pipe' }));
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    assert.equal(tools.some(t => /evaluate|editor-action/.test(t.name)), false);
    const invalid = await client.callTool({ name: 'medium_publish', arguments: { package_id: 'a'.repeat(24), publish: false, verification_receipt: 'bad' } });
    assert.equal(invalid.isError, true);
    const missing = await client.callTool({ name: 'medium_status', arguments: { package_id: 'a'.repeat(24) } });
    assert.equal(missing.isError, true);
    assert.equal(JSON.parse(missing.content[0].text).code, 'ENOENT');
  } finally { await client.close(); await rm(state, { recursive: true, force: true }); }
});
