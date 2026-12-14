import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,truncate,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import request from 'supertest';
import {checkpointRoutes} from './checkpoint-routes';
import {createProjectCheckpoint,restoreProjectCheckpoint,verifyProjectCheckpoint} from './project-checkpoint';
import {publishRender,sampleReceipt,withRenderWorkspace,workRoot,workspaceLease} from './render-storage';
import {maintainStorage,storageReport,siblingProjects} from './storage-policy';

let root:string,repo:string,project:string,production:string,ledger:string;
const day=86_400_000;
const exists=(file:string)=>lstat(file).then(()=>true,(e:any)=>{if(e.code==='ENOENT')return false;throw e;});
const json=(file:string,data:unknown)=>writeFile(file,JSON.stringify(data));
beforeEach(async()=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'cut-storage-test-')));
  repo=join(root,'repo');project=join(root,'project');production=join(project,'production');
  ledger=join(production,'segment-reviews.json');
  await mkdir(join(repo,'workbench-local'),{recursive:true});
  await mkdir(production,{recursive:true});
  await json(join(repo,'package.json'),{version:'1.0.0'});
  await json(join(production,'production.json'),{state:{revision:1,scenes:[]}});
  await json(ledger,{version:1,renders:[],approvals:[]});
});
afterEach(async()=>{vi.restoreAllMocks();await rm(root,{recursive:true,force:true});});

async function sample(managed=true) {
  const id=randomUUID(),sampleId=randomUUID();
  const folder=await withRenderWorkspace(project,async scratch=>{
    const out=join(scratch,id);await mkdir(out);
    await mkdir(join(scratch,'media'));await mkdir(join(scratch,'bundle'));
    await writeFile(join(out,'review.mp4'),'sound-'+id);
    await writeFile(join(out,'picture.mp4'),'silent-'+id);
    await writeFile(join(out,'scene-example.tsx'),'source');
    await json(join(out,'snapshot.json'),{plan:{scenes:[]},cut:{revision:1}});
    return publishRender(production,out,managed?sampleId:undefined);
  });
  return {id,sampleId,folder};
}

async function pack(letter:string,bytes=100) {
  const folder=join(repo,'node_modules','.cache','webpack','remotion-production-4.0.489',letter.repeat(32));
  await mkdir(folder,{recursive:true});
  const file=join(folder,'index.pack');
  await writeFile(file,'');await truncate(file,bytes);
  return folder;
}

it('removes only the unpublished workspace on failure or cancellation, leaving original media intact',async()=>{
  const source=join(project,'media');
  await mkdir(source);await writeFile(join(source,'original'),'unchanged');
  for (const cancel of [false,true]) {
    await expect(withRenderWorkspace(project,async scratch=>{
      await mkdir(join(scratch,'bundle'));
      await symlink(source,join(scratch,'bundle','public'),'dir');
      await writeFile(join(scratch,'partial.mp4'),'unfinished');
      if(cancel)AbortSignal.abort().throwIfAborted();
      throw Error('failed');
    })).rejects.toThrow();
  }
  expect(await readFile(join(source,'original'),'utf8')).toBe('unchanged');
  expect(await readdir(join(project,workRoot))).toEqual([]);
  expect(await exists(join(production,'renders'))).toBe(false);
});

it('retains whole render groups referenced by URL, history ID, approval hash or snapshot, and all unmarked output',async()=>{
  const [history,approved,latest,nested,orphan,tampered,extra]=await Promise.all(Array.from({length:7},()=>sample()));
  const legacy=await sample(false);
  const receipt=JSON.parse(await readFile(join(approved.folder,sampleReceipt),'utf8'));
  await json(ledger,{version:1,renders:[{id:history.sampleId}],approvals:[{pictureHash:receipt.files['picture.mp4']}]});
  await json(join(production,'last-sample.json'),{url:'/production-media/renders/'+latest.id+'/review.mp4'});
  await json(join(legacy.folder,'snapshot.json'),{segments:[{id:nested.sampleId}]});
  await writeFile(join(tampered.folder,'picture.mp4'),'new content');
  await writeFile(join(extra.folder,'user.txt'),'keep');
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now+13*day);
  expect((await storageReport(repo,project)).count).toBe(0);
  clock.mockReturnValue(now+15*day);
  const report=await storageReport(repo,project);
  expect(report).toMatchObject({sampleCount:1,reviews:8,pictures:8,count:1});
  await json(join(production,'approval.json'),{selected:orphan.sampleId});
  await expect(maintainStorage(repo,project,report.token)).rejects.toThrow('刷新');
  expect(await exists(orphan.folder)).toBe(true);
  await json(join(production,'approval.json'),{});
  expect(await maintainStorage(repo,project)).toEqual({count:1,bytes:report.sampleBytes});
  expect(await exists(orphan.folder)).toBe(false);
  for (const keep of [history,approved,latest,nested,legacy,tampered,extra]) {
    expect(await readdir(keep.folder)).toEqual(expect.arrayContaining(['picture.mp4','review.mp4','snapshot.json','scene-example.tsx']));
  }
  expect(await readdir(join(project,workRoot))).toEqual([]);
});

it('vetoes sample expiry for unreadable, incomplete or linked indices and existing backup trees',async()=>{
  const {folder}=await sample();
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+15*day);
  await writeFile(ledger,'{');expect((await maintainStorage(repo,project)).count).toBe(0);
  await json(ledger,{});expect((await maintainStorage(repo,project)).count).toBe(0);
  await rm(ledger);expect((await maintainStorage(repo,project)).count).toBe(0);
  await json(ledger,{version:1,renders:[],approvals:[]});
  const alias=join(project,'linked.json');
  await symlink(ledger,alias);expect((await maintainStorage(repo,project)).count).toBe(0);
  await rm(alias);
  await json(join(root,'checkpoint.json'),{});
  expect((await maintainStorage(repo,project)).count).toBe(0);
  expect(await exists(folder)).toBe(true);
});

it('caps only known Remotion packs, oldest first, and ignores links or mixed content',async()=>{
  const first=await pack('a',3_000_000_000);
  const past=new Date(Date.now()-day);
  await utimes(join(first,'index.pack'),past,past);await utimes(first,past,past);
  const recent=await pack('b',3_000_000_000);
  const mixed=await pack('c');await writeFile(join(mixed,'original.mp4'),'keep');
  const linked=await pack('d');await symlink(join(first,'index.pack'),join(linked,'1.pack'));
  expect(await maintainStorage(repo,project)).toEqual({count:1,bytes:3_000_000_000});
  expect(await exists(first)).toBe(false);
  expect((await storageReport(repo,project)).cacheBytes).toBe(3_000_000_000);
  expect(await Promise.all([recent,mixed,linked].map(exists))).toEqual([true,true,true]);
});

it('only expires abandoned work with a valid lease after the grace period',async()=>{
  const working=await Promise.all([process.pid,2147483646,undefined,2147483646].map(async (pid,index)=>{
    const id=randomUUID(),folder=join(project,workRoot,id);
    await mkdir(folder,{recursive:true});
    if(pid)await json(join(folder,workspaceLease),{kind:'codex-cut-temporary-v1',id,pid,started:Date.now()});
    await writeFile(join(folder,index===3?'user-original.mov':'picture.mp4'),'unfinished');
    return folder;
  }));
  expect((await maintainStorage(repo,project)).count).toBe(0);
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+2*day);
  expect((await maintainStorage(repo,project)).count).toBe(1);
  expect(await Promise.all(working.map(exists))).toEqual([true,false,true,true]);
});

it('backs up and restores the whole review dependency set, omitting only generated staging locations',async()=>{
  const {folder,id}=await sample(false);
  for(const name of ['media','segments','bundle']) {
    await mkdir(join(folder,name));await writeFile(join(folder,name,'copy'),'regenerable');
  }
  await writeFile(join(folder,'concat.txt'),'temporary');
  await mkdir(join(project,'media'));await writeFile(join(project,'media','original'),'keep');
  await writeFile(join(repo,'workbench-local','app.ts'),'code');
  const destination=join(root,'backup'),restored=join(root,'restored');
  await createProjectCheckpoint({repo,project,destination});
  await verifyProjectCheckpoint(destination);await restoreProjectCheckpoint(destination,restored);
  expect((await readdir(join(restored,'project','production','renders',id))).sort()).toEqual(['picture.mp4','review.mp4','scene-example.tsx','snapshot.json']);
  expect(await readFile(join(restored,'project','media','original'),'utf8')).toBe('keep');
  expect(await exists(join(folder,'media','copy'))).toBe(true);
});

it('accepts only a validated plan and blocks cleanup while the project is busy',async()=>{
  const folder=await pack('a');
  let active=true;
  const routes=checkpointRoutes({repo,project,assertIdle:async()=>{if(active)throw Error('busy');}});
  const app=express();app.use(express.json());app.use(routes);
  app.use((e:any,_req:any,res:any,_next:any)=>res.status(409).json({error:e.message}));
  const planToken=(await request(app).get('/storage')).body.token;
  expect((await request(app).post('/storage').send({planToken})).status).toBe(409);
  active=false;
  for(const input of [{},{planToken,folder:project},{planToken:'0'.repeat(64)}]){
    expect((await request(app).post('/storage').send(input)).status).toBe(409);
  }
  expect(await exists(folder)).toBe(true);
  expect((await request(app).post('/storage').send({planToken})).body).toEqual({count:1,bytes:100});
  expect(await exists(folder)).toBe(false);
  expect(routes.isBusy()).toBe(false);
});

it('limits the read-only overview to identified content projects, sorted by size',async()=>{
  const dirs=[];
  for(const code of ['001','002','003']){
    const contentId='C20260101-'+code,folder=join(root,'10-内容项目',contentId+'_示例','02-制作文件','视频','Codex-Cut工程');
    await mkdir(folder,{recursive:true});dirs.push(folder);
    if(code!=='003')await json(join(folder,'content-project.json'),{version:1,contentId,name:'示例'});
  }
  await writeFile(join(dirs[1],'movie.mp4'),'larger');
  expect((await siblingProjects(dirs[0])).map(item=>item.id)).toEqual(['C20260101-002','C20260101-001']);
  expect(await siblingProjects(project)).toEqual([]);
});
