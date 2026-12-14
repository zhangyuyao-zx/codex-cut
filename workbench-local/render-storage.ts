import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, mkdir, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

export const runId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const workRoot = '.codex-cut-render-work';
export const sampleReceipt = '.codex-cut-sample.json';
export const workspaceLease = '.owner.json';

// One-off entry points include a nonce and can never reuse a disk cache.
// The link is private to this render. Windows falls back to a temporary copy.
export function ephemeralBundle(scratch: string) {
  return {outDir: path.join(scratch, 'bundle'), enableCaching: false, symlinkPublicDir: process.platform !== 'win32'};
}

export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function plainDirectory(folder: string) {
  const st = await lstat(folder);
  if (!st.isDirectory() || await realpath(folder) !== path.resolve(folder)) throw Error('存储目录不能经过软链接');
  return st;
}

async function ensureChild(parent: string, name: string) {
  const folder = path.join(parent, name);
  try { await mkdir(folder,{mode:0o700}); }
  catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  await plainDirectory(folder);
  return folder;
}

/** Only this process's unpublished work is removed, including on cancellation.
 * The project and scratch folder are on the same volume for copy-on-write/rename.
 */
export async function withRenderWorkspace<T>(project: string, work: (folder: string) => Promise<T>): Promise<T> {
  const root = await realpath(project);
  const base = await ensureChild(root, workRoot);
  const id = randomUUID(), folder = path.join(base, id);
  await mkdir(folder, {mode:0o700});
  const original = await plainDirectory(folder);
  try {
    await writeFile(path.join(folder, workspaceLease), JSON.stringify({
      kind: 'codex-cut-temporary-v1', id, pid: process.pid, started: Date.now(),
    }), {flag:'wx', mode:0o600});
    return await work(folder);
  } finally {
    try {
      const now = await plainDirectory(folder);
      if (now.dev !== original.dev || now.ino !== original.ino) throw Error('临时目录已变更');
      await rm(folder, {recursive:true, force:true, maxRetries:3});
    } catch (error) {
      // A cleanup failure must not relabel an already published render as failed.
      console.warn('渲染临时目录暂未回收',error);
    }
  }
}

/** Keep the picture, review, snapshot and generated source together at the stable URL. */
export async function publishRender(production: string, output: string, sampleId?: string, signal?:AbortSignal) {
  signal?.throwIfAborted();
  const id = path.basename(output);
  if (!runId.test(id)) throw Error('渲染编号无效');
  const folder = await ensureChild(await realpath(production), 'renders');
  const dest = path.join(folder,id);
  try { await lstat(dest); throw Error('该渲染编号已存在'); }
  catch (e: any) { if (e.code !== 'ENOENT') throw e; }
  if (sampleId && runId.test(sampleId)) {
    const files: Record<string,string> = {};
    for (const name of await readdir(output)) files[name] = await digest(path.join(output, name));
    await writeFile(path.join(output, sampleReceipt), JSON.stringify({
      kind:'codex-cut-sample-v1', id, sampleId, created:Date.now(), files,
    }), {flag:'wx'});
  }
  signal?.throwIfAborted();
  await rename(output,dest);
  return dest;
}

/** Only match known legacy staging locations while creating a NEW checkpoint.
 * The verifier and restorer always use the entire original manifest.
 */
export function legacyScratch(relative: string) {
  const [production, renders, id, leaf, ...rest] = relative.split(path.sep);
  return production === 'production' && renders === 'renders' && runId.test(id)
    && rest.length === 0 && ['media', 'bundle', 'segments', 'concat.txt'].includes(leaf);
}
