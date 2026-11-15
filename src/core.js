import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, open, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

export class WorkflowError extends Error {
  constructor(code, message, recovery) { super(message); this.code = code; this.recovery = recovery; }
}
export const digest = value => createHash('sha256').update(value).digest('hex');
export const prose = text => text.replace(/\s+/g, ' ').trim();
export const codeText = text => text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n$/, '');
export const stateRoot = resolve(process.env.MEDIUM_PUBLISHER_STATE || join(homedir(), '.local/share/medium-publisher-mcp'));
export const idSchema = /^[a-f0-9]{24}$/;
export function folder(id) {
  if (!idSchema.test(id)) throw new WorkflowError('INVALID_ID', 'Invalid package ID.');
  return join(stateRoot, id);
}
export async function writeJson(file, value) {
  await mkdir(resolve(file, '..'), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(temp, file);
}
export async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')); }
export async function journal(id) {
  try { return await readJson(join(folder(id), 'journal.json')); }
  catch (error) { if (error.code === 'ENOENT') return { id, phase: 'prepared' }; throw error; }
}
export async function saveJournal(value) { await writeJson(join(folder(value.id), 'journal.json'), value); }
export async function exclusive(task) {
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const lock = join(stateRoot, 'operation.lock');
  let handle;
  try { handle = await open(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await readJson(lock).catch(() => ({}));
    let alive = true;
    if (Number.isInteger(owner.pid)) {
      try { process.kill(owner.pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
    }
    if (alive) throw new WorkflowError('BUSY', 'Another Medium operation is running. Retry after it finishes.');
    await unlink(lock);
    return exclusive(task);
  }
  try { await handle.writeFile(JSON.stringify({ pid: process.pid })); return await task(); }
  finally { await handle.close(); await unlink(lock); }
}
