import {createHash} from 'node:crypto';
import {lstat, readdir, readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import {digest, plainDirectory, runId, sampleReceipt, workRoot, workspaceLease} from './render-storage';

export const cacheLimit = 5_000_000_000;
const day = 86_400_000;
const sampleLifetime = 14 * day;
type Kind = 'cache' | 'scratch' | 'sample';
type Item = {kind:Kind; folder:string; bytes:number; modified:number; identity:string};
type Visitor = (file:string, size:number) => Promise<void>;

async function childFolders(root:string) {
  try {
    await plainDirectory(root);
    return (await readdir(root,{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>e.name).sort();
  } catch(error:any) {
    if (error.code==='ENOENT') return [];
    throw error;
  }
}

// Do not follow links, count special files or descend into other filesystems.
async function walk(root:string, visit:Visitor, strict=false, device?:number):Promise<number> {
  const info=await lstat(root);
  if (info.isSymbolicLink() || (device!==undefined && info.dev!==device)) {
    if (strict) throw Error('有无法确认的工程链接');
    return 0;
  }
  if (info.isFile()) {await visit(root,info.size);return info.size;}
  let bytes=0;
  if (info.isDirectory()) {
    for (const name of await readdir(root)) {
      if (strict && device===undefined && name===workRoot) continue;
      bytes+=await walk(path.join(root,name),visit,strict,info.dev);
    }
  }
  return bytes;
}

async function describe(folder:string,kind:Kind):Promise<Item|null> {
  const root=await plainDirectory(folder);
  let modified=root.mtimeMs,bytes=0;
  const sig=createHash('sha256');
  async function inspect(file:string):Promise<boolean> {
    const st=await lstat(file);
    const rel=path.relative(folder,file);
    if (st.dev!==root.dev) return false;
    if (kind==='scratch' && rel && path.dirname(rel)==='.') {
      const knownDir=st.isDirectory() && (runId.test(rel) || ['media','bundle','segments'].includes(rel));
      const knownFile=st.isFile() && (rel===workspaceLease ||
        /^(entry\.tsx|concat\.txt|picture\.mp4|review\.mp4|clip-\d+\.mp4|sample-r\d+-\d+\.mp4)$/.test(rel));
      if (!knownDir && !knownFile) return false;
    }
    sig.update(JSON.stringify([rel,st.dev,st.ino,st.size,st.ctimeMs,st.mtimeMs]));
    modified=Math.max(modified,st.mtimeMs);
    if (st.isSymbolicLink()) {
      // A throwaway bundle may contain this one link. rm unlinks it without traversal.
      return kind==='scratch' && rel===path.join('bundle','public');
    }
    if (st.isFile() && st.nlink===1) {bytes+=st.size;return true;}
    if (!st.isDirectory() || (rel && kind!=='scratch')) return false;
    for(const name of (await readdir(file)).sort()) {
      if (!await inspect(path.join(file,name))) return false;
    }
    return true;
  }
  return await inspect(folder) ? {folder,kind,bytes,modified,identity:sig.digest('hex')} : null;
}

async function cacheGroups(repo:string) {
  const base=path.join(repo,'node_modules','.cache','webpack'),items:Item[]=[];
  for (const name of await childFolders(base)) {
    if (!/^remotion-production-\d+\.\d+\.\d+$/.test(name)) continue;
    const version=path.join(base,name);
    for (const id of await childFolders(version)) {
      if (!/^[a-f0-9]{32}$/.test(id)) continue;
      const folder=path.join(version,id), names=await readdir(folder);
      if (!names.includes('index.pack') || names.some(n=>!/^(index|\d+)\.pack(\.old)?$/.test(n))) continue;
      const item=await describe(folder,'cache');
      if (item) items.push(item);
    }
  }
  return items.sort((a,b)=>a.modified-b.modified || a.folder.localeCompare(b.folder));
}

async function readRecord(file:string) {
  const st=await lstat(file);
  if (!st.isFile() || st.nlink!==1 || st.size>1_000_000) throw Error('标记异常');
  return JSON.parse(await readFile(file,'utf8'));
}
async function abandonedWork(project:string, now:number) {
  const root=path.join(project,workRoot),items:Item[]=[];
  for (const id of await childFolders(root)) {
    if (!runId.test(id)) continue;
    const folder=path.join(root,id);
    try {
      const lease=await readRecord(path.join(folder,workspaceLease));
      if (lease.kind!=='codex-cut-temporary-v1' || lease.id!==id || !Number.isSafeInteger(lease.started) ||
          now-lease.started<day || !Number.isSafeInteger(lease.pid) || lease.pid<=0) continue;
      try {process.kill(lease.pid,0);continue;} catch(e:any) {if(e.code!=='ESRCH') continue;}
      const item=await describe(folder,'scratch');
      if (item && now-item.modified>=day) items.push(item);
    } catch { /* Unknown work is retained. */ }
  }
  return items;
}

async function expiredSamples(project:string, now:number) {
  const root=path.join(project,'production','renders');
  const candidates:{item:Item; receipt:any}[]=[];
  for(const id of await childFolders(root)) {
    if (!runId.test(id)) continue;
    const folder=path.join(root,id);
    try {
      const receipt=await readRecord(path.join(folder,sampleReceipt));
      if (receipt.kind!=='codex-cut-sample-v1' || receipt.id!==id || typeof receipt.sampleId!=='string' || !runId.test(receipt.sampleId)
          || !Number.isSafeInteger(receipt.created) || now-receipt.created<sampleLifetime) continue;
      const item=await describe(folder,'sample');
      if (!item || now-item.modified<sampleLifetime) continue;
      const names=(await readdir(folder)).filter(name=>name!==sampleReceipt);
      if (!['picture.mp4','review.mp4','snapshot.json'].every(n=>names.includes(n)) ||
          names.length!==Object.keys(receipt.files).length ||
          !names.every(n=>Object.hasOwn(receipt.files,n) && /^[0-9a-f]{64}$/.test(receipt.files[n])) ||
          names.some(n=>!/^(picture\.mp4|review\.mp4|snapshot\.json|component-render\.tsx|scene-[\w-]+\.tsx)$/.test(n))) continue;
      candidates.push({item, receipt});
    } catch { /* No explicit receipt, no expiry. This includes every legacy run. */ }
  }
  if(!candidates.length) return [];
  const referenced=new Set<string>();
  // Include history, approvals, alternates, active cuts, delivery, editor and snapshot references.
  // An unreadable or malformed index vetoes expiry, never an excuse to delete.
  try {
    const ledger=JSON.parse(await readFile(path.join(project,'production','segment-reviews.json'),'utf8'));
    if (ledger?.version!==1 || !Array.isArray(ledger.renders) || !Array.isArray(ledger.approvals)) return [];
    const state=JSON.parse(await readFile(path.join(project,'production','production.json'),'utf8'));
    if (!state?.state || !Array.isArray(state.state.scenes)) return [];
    await walk(project,async(file,size)=>{
      if (file.endsWith('.json.tmp') || file.endsWith('.tmp') && file.includes('.json.')) throw Error('工程记录正在写入');
      if (!file.endsWith('.json') || path.basename(file)===sampleReceipt) return;
      if (size>32_000_000) throw Error('工程索引过大');
      const value=JSON.stringify(JSON.parse(await readFile(file,'utf8')));
      for (const id of value.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{64}/gi)??[]) referenced.add(id.toLowerCase());
    },true);
  } catch {return [];}
  const out:Item[]=[];
  for (const {item,receipt} of candidates) {
    if ([receipt.id,receipt.sampleId,receipt.files['picture.mp4'],receipt.files['review.mp4']].some(key=>referenced.has(key))) continue;
    let ok=true;
    for (const [file,hash] of Object.entries(receipt.files)) {
      if (path.basename(file)!==file || await digest(path.join(item.folder,file))!==hash) {ok=false;break;}
    }
    if(ok)out.push(item);
  }
  return out;
}

const total=(items:Item[])=>items.reduce((sum,o)=>sum+o.bytes,0);
async function plan(repo:string, project:string, auto:boolean, now:number) {
  await plainDirectory(project);
  const groups=await cacheGroups(repo);
  // An opened checkpoint must stay verifiable, including its original dependency set.
  const archived=await lstat(path.join(project,'..','checkpoint.json')).then(()=>true,(e:any)=>e.code!=='ENOENT');
  const scratch=archived?[]:await abandonedWork(project, now),samples=archived?[]:await expiredSamples(project, now);
  let left=total(groups);
  const cache:Item[]=[];
  for(const group of groups) {
    if(auto && left<=cacheLimit) break;
    cache.push(group);left-=group.bytes;
  }
  const items=[...samples,...scratch,...cache];
  const token=createHash('sha256').update(JSON.stringify([project,items])).digest('hex');
  return {items,summary:{token, cacheBytes:total(groups),cacheLimit,cacheCount:groups.length,
    scratchBytes:total(scratch),sampleBytes:total(samples),sampleCount:samples.length,
    reclaimable:total(items),count:items.length}};
}

export async function storageReport(repo:string,project:string) {
  const {summary}=await plan(repo,project,false,Date.now());
  let renders=0,pictures=0,reviews=0,staging=0;
  const renderPath=path.join(project,'production','renders')+path.sep;
  const bytes=await walk(project,async(file,size)=>{
    if (file.startsWith(renderPath)) {
      renders+=size;
      if(path.basename(file)==='picture.mp4')pictures++;
      if(path.basename(file)==='review.mp4')reviews++;
    }
    if(file.startsWith(path.join(project,workRoot)+path.sep))staging+=size;
  });
  const identity=await projectIdentity(project);
  return {...summary,projectName:identity?.name||path.basename(project),projectBytes:bytes,renderBytes:renders,
    protectedBytes:bytes-summary.sampleBytes-summary.scratchBytes,pictures,reviews,staging};
}

/** Must run under the same exclusive session as checkpoint creation. No caller-supplied paths. */
export async function maintainStorage(repo:string,project:string,expected?:string) {
  const auto=expected===undefined;
  const {items,summary}=await plan(repo,project,auto,Date.now());
  if (!auto && expected!==summary.token) throw Error('存储内容已变化，请刷新后重新确认');
  let bytes=0, count=0;
  for (const item of items) {
    const current=await describe(item.folder,item.kind);
    if (!current || current.identity!==item.identity) continue;
    await rm(item.folder,{recursive:true,force:false});
    bytes+=item.bytes;count++;
  }
  return {bytes,count};
}

async function projectIdentity(project:string) {
  try {
    await plainDirectory(project);
    const value=await readRecord(path.join(project,'content-project.json'));
    if (value?.version===1 && typeof value.contentId==='string' && /^C\d{8}-\d{3}$/.test(value.contentId) &&
        typeof value.name==='string' && value.name.trim() && value.name.length<=200) {
      return {id:value.contentId as string,name:value.name as string};
    }
  } catch { /* Do not count unknown or inaccessible projects. */ }
  return null;
}

// Read-only, opt-in. Only the established content workspace layout is eligible.
// Never accept a search root from the browser or pass sibling paths to maintenance.
export async function siblingProjects(project:string) {
  const suffix=path.join('02-制作文件','视频','Codex-Cut工程');
  const parent=path.resolve(project,'../../..'), root=path.dirname(parent);
  const identity=await projectIdentity(project);
  const rows:{name:string;id:string;bytes:number;current:boolean}[]=[];
  if (!identity || path.basename(root)!=='10-内容项目' || path.join(parent,suffix)!==project ||
      !path.basename(parent).startsWith(identity.id+'_')) return rows;
  for (const folder of await childFolders(root)) {
    if(!/^C\d{8}-\d{3}_/.test(folder)) continue;
    const dir=path.join(root,folder,suffix);
    const info=await projectIdentity(dir);
    if (!info || !folder.startsWith(info.id+'_')) continue;
    try {
      const bytes=await walk(dir,async()=>{});
      rows.push({...info,bytes,current:dir===project});
    } catch { /* A disappearing or unreadable project is never a zero-byte project. */ }
  }
  return rows.sort((a,b)=>b.bytes-a.bytes);
}
