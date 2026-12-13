import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile,mkdtemp,copyFile,rm,mkdir,writeFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const plugin=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const root=resolve(plugin,'../../..');
const previousRoot=process.env.CODEX_CUT_ROOT;
process.env.CODEX_CUT_ROOT=root;
after(()=>{if(previousRoot===undefined)delete process.env.CODEX_CUT_ROOT;else process.env.CODEX_CUT_ROOT=previousRoot;});
const {invoke,tools,productionRuntimeStatus,sceneNarration}=await import('./bridge.mjs');
const {projectDirectory}=await import(pathToFileURL(resolve(root,'workbench-local/project-location.mjs')).href);
const digest=async f=>createHash('sha256').update(await readFile(resolve(root,f))).digest('hex');
test('runtime mismatch is explicit without restarting or claiming new capability',()=>{
 assert.equal(productionRuntimeStatus({productionAuthoringGateVersion:1}).compatibleWithNewWorkflow,false);
 assert.equal(productionRuntimeStatus({productionAuthoringGateVersion:2}).compatibleWithNewWorkflow,false);
 assert.equal(productionRuntimeStatus({productionAuthoringGateVersion:3}).compatibleWithNewWorkflow,true);
 assert.equal(productionRuntimeStatus({}).actual,0);
});
test('seven discoverable tools and exact argument validation',async()=>{
 assert.equal(tools.length,7);assert.equal(new Set(tools.map(t=>t.name)).size,7);
 await assert.rejects(invoke('approve_segment',{sceneId:'x',key:'x',renderId:'x',userConfirmed:false}),/明确认可/);
 await assert.rejects(invoke('update_project',{operation:'production/approve',expectedRevision:0,data:{}}),/选项无效/);
 await assert.rejects(invoke('read_project',{url:'https://example.com'}),/不支持/);
});
test('real project read and stale mutation leave cut and production untouched',async t=>{
 if(process.env.CODEX_CUT_LIVE_TESTS!=='1'){t.skip('Opt-in live project check: CODEX_CUT_LIVE_TESTS=1');return;}
 const status=await invoke('workbench_status');if(!status.running){t.skip('Configured workbench is offline; live read-only check requires its existing service');return;}
 const files=['cut/roughcut.json','production/production.json'].map(file=>resolve(status.projectDir,file));
 const before=await Promise.all(files.map(digest));
 const c=await invoke('read_project',{section:'summary'});assert.equal(c.workbenchRoot,root);assert(Array.isArray(c.scenes));assert(!Object.hasOwn(c,'token'));
 if(c.scenes[0]){const detail=await invoke('read_project',{section:'production',sceneId:c.scenes[0].id});assert.equal(detail.scene.id,c.scenes[0].id);}
 await assert.rejects(invoke('update_project',{operation:'production/parameters',expectedRevision:999999,data:{sceneId:c.scenes[0]?.id??'unused-scene',patch:{}}}),/版本已变化|未保存/);
 assert.deepEqual(await Promise.all(files.map(digest)),before);
});
test('wrong localhost service identity rejected before any write',async t=>{
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
 let count=0;globalThis.fetch=async()=>{count++;return new Response(JSON.stringify({appId:'other-app',ready:true,root}));};
 await assert.rejects(invoke('render_segment',{sceneId:'x',expectedRevision:0}),/不是配置/);assert.equal(count,1);
});
test('unsaved draft blocks writes before fetching token',async t=>{
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const urls=[];
 globalThis.fetch=async url=>{urls.push(url);return new Response(JSON.stringify(url.endsWith('/health')?{appId:'codex-local-video-workbench',ready:true,root,projectDir:projectDirectory(root)}:{selection:{hasUnsavedChanges:true}}));};
 await assert.rejects(invoke('render_segment',{sceneId:'x',expectedRevision:0}),/未保存/);assert(!urls.some(u=>u.endsWith('/bootstrap')));
});
test('stdio initialize, tool discovery and actual status response',async()=>{
 const child=spawn(process.execPath,['./scripts/bridge.mjs','--mcp'],{cwd:plugin,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);
 const exit=new Promise(r=>child.once('close',r));
 for(const msg of [{id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'1'}}},{method:'notifications/initialized'},{id:2,method:'tools/list'},{id:3,method:'tools/call',params:{name:'workbench_status',arguments:{}}}])child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
 child.stdin.end();assert.equal(await exit,0,err);const replies=out.trim().split('\n').map(JSON.parse);assert.equal(replies.length,3);assert.equal(replies[0].result.serverInfo.name,'codex-cut');assert.equal(replies[1].result.tools.length,7);const status=JSON.parse(replies[2].result.content[0].text);assert.equal(typeof status.running,'boolean');assert.equal(status.workbenchRoot,root);if(!status.running)assert(status.message);
});

test('environment root works without a local configuration file',async t=>{
 const folder=await mkdtemp(resolve(tmpdir(),'codex-cut-bridge-'));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 const entry=resolve(folder,'bridge.mjs');await copyFile(resolve(plugin,'scripts/bridge.mjs'),entry);
 const child=spawn(process.execPath,[entry,'--mcp'],{env:{...process.env,CODEX_CUT_ROOT:root},stdio:['pipe','pipe','pipe']});
 let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);
 const exit=new Promise(r=>child.once('close',r));
 child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n');
 assert.equal(await exit,0,err);
 const metadata=JSON.parse(await readFile(resolve(plugin,'.codex-plugin/plugin.json'),'utf8'));
 assert.equal(JSON.parse(out.trim()).result.serverInfo.version,metadata.version);
});

function mockService(t,{dirty=false,productionRevision=7,cutRevision=13,libraryRevision=40,library={},production={},scopedProduction=production}={}){
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const calls=[];
 const state={revision:libraryRevision,assets:[],packs:[],references:[],favorites:[],active:null,...library};
 globalThis.fetch=async(url,options={})=>{
  const pathname=new URL(url).pathname,body=options.body?JSON.parse(options.body):undefined;calls.push({path:pathname,query:new URL(url).search,method:options.method??'GET',body,headers:options.headers});
  const output=pathname==='/api/health'?{appId:'codex-local-video-workbench',ready:true,root,directorWorkflowVersion:1,projectDir:projectDirectory(root)}:
   pathname==='/api/production'?{plan:{revision:productionRevision},selection:{hasUnsavedChanges:dirty,sceneId:'existing-scene'},...production}:
   pathname==='/api/production/context'?scopedProduction:
   pathname==='/api/cut'&&options.method!=='POST'?{revision:cutRevision}:
   pathname==='/api/visual-library'&&options.method!=='POST'?state:
   pathname==='/api/bootstrap'?{token:'test-only-token'}:{path:pathname,updated:options.method==='POST'};
  return new Response(JSON.stringify(output));
 };
 return {calls,state};
}

test('production reads preserve authoring gates and scope single-scene checks to the native context',async t=>{
 const production={plan:{revision:7,scenes:[{id:'s01'}],requests:[],feedback:[]},cut:{revision:13},resolved:{scenes:[{id:'s01'}]},sceneEditors:{s01:{}},designStatus:{s01:{}},segmentReviews:[],authoring:{ok:false,errors:['s02 missing']},authoringReviews:{s01:{ok:true}},authoringDelivery:{ok:false}};
 const scopedProduction={...production,authoring:{ok:true,errors:[]}};
 const {calls}=mockService(t,{production,scopedProduction});
 for(const section of ['summary','production']){
  const all=await invoke('read_project',{section});
  assert.deepEqual(all.authoring,production.authoring);assert.deepEqual(all.authoringReviews,production.authoringReviews);assert.deepEqual(all.authoringDelivery,production.authoringDelivery);
 }
 const detail=await invoke('read_project',{section:'production',sceneId:'s01'});
 assert.equal(detail.scene.id,'s01');assert.deepEqual(detail.authoring,scopedProduction.authoring);assert.deepEqual(detail.authoringReviews,scopedProduction.authoringReviews);assert.deepEqual(detail.authoringDelivery,scopedProduction.authoringDelivery);
 assert(calls.some(call=>call.path==='/api/production/context'&&call.query==='?sceneId=s01'));
 assert(!calls.some(call=>call.method!=='GET'));
});

test('scoped production puts the actual retained speech and local timing beside the scene without making edits',async t=>{
 const production={plan:{revision:7,scenes:[{id:'s01'}],requests:[],feedback:[]},cut:{revision:13},resolved:{scenes:[{id:'s01',startMs:1010,endMs:2200}],words:[
  {sourceId:'outside',text:'前段',startMs:0,endMs:1000},
  {sourceId:'retained-a',text:'发送',startMs:1010,endMs:1300},
  {sourceId:'retained-b',text:'失败',startMs:1810,endMs:2100},
  {sourceId:'next',text:'后段',startMs:2200,endMs:2400},
 ]},sceneEditors:{s01:{}},segmentReviews:[]};
 const {calls}=mockService(t,{production});
 const result=await invoke('read_project',{section:'production',sceneId:'s01'});
 assert.equal(result.narration.available,true);assert.equal(result.narration.text,'发送失败');
 assert.deepEqual(result.narration.words.map(w=>[w.id,w.atMs,w.frame]),[['retained-a',0,0],['retained-b',800,24]]);
 assert.equal(result.narration.durationMs,1190);assert(!calls.some(c=>c.method!=='GET'));
 assert.equal(sceneNarration({resolved:{scenes:[{id:'s01',startMs:null,endMs:null}]}},'s01').available,false);
 production.resolved.words[1].endMs=NaN;
 assert.equal(sceneNarration(production,'s01').available,false);
});

test('scoped production reads the selected reference implementation without changing its project',async t=>{
 const project=await mkdtemp(resolve(tmpdir(),'codex-cut-reference-'));
 const previous=process.env.WORKBENCH_PROJECT_DIR;
 process.env.WORKBENCH_PROJECT_DIR=project;
 t.after(async()=>{if(previous===undefined)delete process.env.WORKBENCH_PROJECT_DIR;else process.env.WORKBENCH_PROJECT_DIR=previous;await rm(project,{recursive:true,force:true});});
 await mkdir(resolve(project,'production'));
 const video=resolve(project,'reference.mp4'),source=resolve(project,'reference.jsx'),book=resolve(project,'production/authoring.json');
 await writeFile(video,'synthetic media identity');await writeFile(source,'export const Shot=()=>null;');
 const original=JSON.stringify({schemaVersion:2,references:{reference:{file:video,sha256:await digest(video),from:0,to:1,learn:'concrete operation',avoid:'generic motion',sourceCode:source,sourceExport:'Shot'}},scenes:[{sceneId:'s01',referenceIds:['reference']}],reviews:{}});
 await writeFile(book,original);
 const production={plan:{revision:7,scenes:[{id:'s01'}],requests:[],feedback:[]},cut:{revision:13},resolved:{scenes:[{id:'s01'}]},sceneEditors:{s01:{}},segmentReviews:[]};
 const {calls}=mockService(t,{production});
 const result=await invoke('read_project',{section:'production',sceneId:'s01'});
 assert.equal(result.referenceStudy.readOnly,true);
 assert.equal(result.referenceStudy.references[0].source.entryExport,'Shot');
 assert.equal(result.referenceStudy.references[0].source.files[0].file,await realpath(source));
 assert(!Object.hasOwn(result.referenceStudy.references[0].source.files[0],'code'));
 assert.equal(await readFile(book,'utf8'),original);assert(calls.every(c=>c.method==='GET'));
});

test('same repository with a different active project is rejected before reads or mutations',async t=>{
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const calls=[];
 globalThis.fetch=async url=>{calls.push(new URL(url).pathname);return new Response(JSON.stringify({appId:'codex-local-video-workbench',ready:true,root,projectDir:resolve(root,'projects/wrong-project')}));};
 await assert.rejects(invoke('update_project',{operation:'production/parameters',expectedRevision:7,data:{}}),/当前工程与所选目录不一致/);
 assert.deepEqual(calls,['/api/health']);
});

test('soundtrack writes preserve guards and carry the selected project identity',async t=>{
 const {calls}=mockService(t);
 const status=await invoke('workbench_status');assert.equal(status.projectDir,projectDirectory(root));
 await invoke('update_project',{operation:'production/soundtrack',expectedRevision:7,data:{path:null,expectedCutRevision:13}});
 const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/production/soundtrack');
 assert.equal(write.headers['x-workbench-project-dir'],encodeURIComponent(projectDirectory(root)));
 assert.equal(write.body.actor,'codex');assert.equal(write.body.expectedCutRevision,13);
});

test('project changes during a write stop it before the POST',async t=>{
 const {calls}=mockService(t),fetch=globalThis.fetch;let healthReads=0;
 globalThis.fetch=async(url,options)=>{
  if(new URL(url).pathname==='/api/health'&&++healthReads===3)
   return new Response(JSON.stringify({appId:'codex-local-video-workbench',ready:true,root,projectDir:resolve(root,'projects/switched')}));
  return fetch(url,options);
 };
 await assert.rejects(invoke('update_project',{operation:'production/soundtrack',expectedRevision:7,data:{path:null,expectedCutRevision:13}}),/当前工程与所选目录不一致/);
 assert(!calls.some(call=>call.method==='POST'));
});

test('new detail selectors validate nested member shape before network and resolve both supported forms',async t=>{
 const {calls}=mockService(t);
 for(const args of [
  {section:'visual-asset',member:{id:'asset',version:'1.0.0',extra:'unsafe'}},
  {section:'visual-asset',member:{id:'../asset',version:'1.0.0'}},
  {section:'style-pack',member:{id:'pack'}},
  {section:'visual-asset',id:'asset'},
  {section:'style-pack',member:{id:'pack',version:'1.0.0'},id:'pack',version:'1.0.0'},
 ]) await assert.rejects(invoke('read_project',args));
 assert.equal(calls.length,0);
 assert.equal((await invoke('read_project',{section:'visual-asset',member:{id:'asset',version:'1.2.3'}})).path,'/api/visual-library/asset/asset/1.2.3');
 assert.equal((await invoke('read_project',{section:'style-pack',id:'pack',version:'2.0.0'})).path,'/api/visual-library/pack/pack/2.0.0');
 const schema=tools.find(tool=>tool.name==='read_project').inputSchema.properties.member;
 assert.deepEqual(schema.required,['id','version']);assert.equal(schema.additionalProperties,false);
 assert(new RegExp(schema.properties.version.pattern).test('1.2.3'));
});

test('new catalog reads preserve candidates, while legacy library alias exposes only new ready assets and packs',async t=>{
 const {calls}=mockService(t,{library:{assets:[{id:'new-ready',name:'Ready',status:'ready'},{id:'new-candidate',name:'Candidate',status:'review'}],packs:[{id:'pack-ready',status:'ready'},{id:'pack-draft',status:'draft'}],references:[{id:'ref-a',name:'Actual reference'}]}});
 const full=await invoke('read_project',{section:'visual-library'});assert.equal(full.assets.length,2);assert.equal(full.packs.length,2);
 const ready=await invoke('read_project',{section:'library'});assert.deepEqual(ready.items.map(item=>item.id),['new-ready']);assert.deepEqual(ready.packs.map(item=>item.id),['pack-ready']);assert.equal(ready.legacySelection,false);
 const searched=await invoke('read_project',{section:'visual-library',query:'Candidate'});assert.deepEqual(searched.assets.map(item=>item.id),['new-candidate']);
 assert.equal((await invoke('read_project',{section:'references',query:'Actual'})).references.length,1);
 assert(!calls.some(call=>call.path==='/api/library'));
 assert.equal((await invoke('read_project',{section:'component',componentId:'historical-id'})).legacyCompatibility,true);
});

test('library writes use library revision rather than production revision and preserve an existing user draft',async t=>{
 const {calls}=mockService(t,{dirty:true,productionRevision:7,libraryRevision:40});
 const output=await invoke('update_project',{operation:'visual-library/asset',expectedRevision:40,data:{asset:{id:'new'},expectedRevision:999}});
 const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/visual-library/asset');assert.equal(write.body.expectedRevision,40);
 assert.equal(output.projectSelection.hasUnsavedChanges,true);assert(!Object.hasOwn(output,'token'));assert(calls.some(call=>call.path==='/api/production'));
 calls.length=0;
 await assert.rejects(invoke('update_project',{operation:'visual-library/asset',expectedRevision:7,data:{asset:{}}}),/资产库版本/);
 assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
});

test('prepare and cancel still check library revision even when service endpoints ignore it',async t=>{
 const {calls}=mockService(t);
 for(const operation of ['visual-library/reference-prepare','visual-library/cancel']) {
  calls.length=0;
  await assert.rejects(invoke('update_project',{operation,expectedRevision:7,data:{referenceId:'ref-a',jobId:'job'}}),/资产库版本/);
  assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
  await invoke('update_project',{operation,expectedRevision:40,data:{referenceId:'ref-a',jobId:'job'}});
  assert.equal(calls.filter(call=>call.method==='POST').length,1);
 }
});

test('project asset/style operations continue blocking drafts and force Codex identity',async t=>{
 const {calls}=mockService(t,{dirty:true});
 for(const operation of ['production/visual-asset','production/style-pack'])
  await assert.rejects(invoke('update_project',{operation,expectedRevision:7,data:{}}),/未保存/);
 assert(!calls.some(call=>call.path==='/api/bootstrap'||call.method==='POST'));
});

test('project visual mutations retain production revision checks and cannot use library revision or user actor',async t=>{
 const {calls}=mockService(t);
 await assert.rejects(invoke('update_project',{operation:'production/visual-asset',expectedRevision:40,data:{}}),/制作版本/);
 assert(!calls.some(call=>call.path==='/api/bootstrap'||call.method==='POST'));
 await invoke('update_project',{operation:'production/style-pack',expectedRevision:7,data:{member:{id:'pack',version:'1.0.0'},mode:'preview',actor:'user'}});
 assert.equal(calls.find(call=>call.method==='POST').body.actor,'codex');
});

test('film overview and observations use exact project revision without granting user approval',async t=>{
 const {calls}=mockService(t);
 assert(tools.find(tool=>tool.name==='read_project').inputSchema.properties.section.enum.includes('storyboard'));
 assert.equal((await invoke('read_project',{section:'storyboard'})).path,'/api/production/storyboard');
 assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
 for(const operation of ['production/storyboard','production/visual-review','production/follow-style']){
  calls.length=0;
  await assert.rejects(invoke('update_project',{operation,expectedRevision:40,data:{sceneId:'existing-scene'}}),/制作版本/);
  assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
  await invoke('update_project',{operation,expectedRevision:7,data:{sceneId:'existing-scene',actor:'user'}});
  const write=calls.find(call=>call.method==='POST');
  assert.equal(write.path,'/api/'+operation);assert.equal(write.body.expectedRevision,7);assert.equal(write.body.actor,'codex');
  assert(!calls.some(call=>call.path.endsWith('/approve')));
 }
 calls.length=0;
 await assert.rejects(invoke('update_project',{operation:'production/visual-review',expectedRevision:7,data:{userConfirmed:true}}),/不能代替用户/);
 assert.equal(calls.length,0);
});

test('saved animation reads and adaptation preserve revision and Codex identity guards',async t=>{
 const {calls}=mockService(t);
 assert.equal((await invoke('read_project',{section:'animations'})).path,'/api/production/animation-templates');
 for(const operation of ['production/animation-templates/save','production/animation-templates/preview','production/animation-templates/apply']){
  calls.length=0;
  await assert.rejects(invoke('update_project',{operation,expectedRevision:40,data:{id:'saved',sceneId:'existing-scene',bindings:[]}}),/制作版本/);
  assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
  await invoke('update_project',{operation,expectedRevision:7,data:{id:'saved',sceneId:'existing-scene',bindings:['word'],actor:'user'}});
  const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/'+operation);assert.equal(write.body.actor,'codex');assert.equal(write.body.expectedRevision,7);
 }
});

test('saved animation writes reject unsaved project drafts before fetching a token',async t=>{
 const {calls}=mockService(t,{dirty:true});
 for(const operation of ['production/animation-templates/save','production/animation-templates/preview','production/animation-templates/apply']){
  await assert.rejects(invoke('update_project',{operation,expectedRevision:7,data:{id:'saved',sceneId:'existing-scene',bindings:[]}}),/未保存/);
 }
 assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
});

test('canvas commands share production guards and cannot impersonate the user',async t=>{
 const {calls}=mockService(t);
 for(const operation of ['production/editor/command','production/editor/undo','production/editor/redo']){
  calls.length=0;
  await assert.rejects(invoke('update_project',{operation,expectedRevision:40,data:{sceneId:'existing-scene'}}),/制作版本/);
  assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
  await invoke('update_project',{operation,expectedRevision:7,data:{operationId:'test-id',sceneId:'existing-scene',actor:'user',changes:[]}});
  const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/'+operation);assert.equal(write.body.actor,'codex');
  calls.length=0;
  await invoke('update_project',{operation,expectedRevision:6,data:{operationId:'same-operation',sceneId:'existing-scene',actor:'user',changes:[]}});
  const rebased=calls.find(call=>call.method==='POST');assert.equal(rebased.body.expectedRevision,6);assert.equal(rebased.body.operationId,'same-operation');assert.equal(rebased.body.actor,'codex');
 }
});

test('canvas writes leave unsaved browser drafts intact',async t=>{
 const {calls}=mockService(t,{dirty:true});
 await assert.rejects(invoke('update_project',{operation:'production/editor/command',expectedRevision:7,data:{sceneId:'existing-scene'}}),/未保存/);
 assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
});

test('cut writes still use cut revision independently from production and library',async t=>{
 const {calls}=mockService(t);
 for(const expectedRevision of [7,40])await assert.rejects(invoke('update_project',{operation:'cut/ranges',expectedRevision,data:{ranges:[]}}),/粗剪版本/);
 assert(!calls.some(call=>call.method==='POST'));
 await invoke('update_project',{operation:'cut/ranges',expectedRevision:13,data:{ranges:[]}});
 const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/cut/ranges');assert.equal(write.body.expectedRevision,13);
});

test('timeline writes enforce domain revisions and Codex identity',async t=>{
 const {calls}=mockService(t);
 for(const operation of ['cut/clips','cut/split','production/event-edit']){
  calls.length=0;const expectedRevision=operation.startsWith('cut/')?13:7;
  await assert.rejects(invoke('update_project',{operation,expectedRevision:40,data:{}}),/版本/);
  assert(!calls.some(call=>call.method==='POST'||call.path==='/api/bootstrap'));
  await invoke('update_project',{operation,expectedRevision,data:{actor:'user',clipId:'clip',sourceFrame:30,sceneId:'existing-scene',eventId:'beat:word',offsetFrames:2}});
  const write=calls.find(call=>call.method==='POST');assert.equal(write.path,'/api/'+operation);assert.equal(write.body.expectedRevision,expectedRevision);
  if(operation.startsWith('production/'))assert.equal(write.body.actor,'codex');
 }
});

test('update_project cannot select ready versions or forge accepted reviews',async t=>{
 const {calls}=mockService(t);
 for(const operation of ['visual-library/asset-status','visual-library/pack-status'])
  await assert.rejects(invoke('update_project',{operation,expectedRevision:40,data:{status:'ready',userConfirmed:true}}),/选项无效/);
 await assert.rejects(invoke('update_project',{operation:'visual-library/asset',expectedRevision:40,data:{userConfirmed:true}}),/不能代替用户/);
 await assert.rejects(invoke('update_project',{operation:'visual-library/asset-review',expectedRevision:40,data:{review:{kind:'accepted'}}}),/自评不等于用户/);
 assert.equal(calls.length,0);
 for(const operation of ['visual-library/asset-review','visual-library/pack-preview'])await invoke('update_project',{operation,expectedRevision:40,data:{member:{id:'asset',version:'1.0.0'},...(operation.endsWith('asset-review')?{review:{kind:'reuse',previewId:'actual-preview',note:'observed'}}:{})}});
 assert.equal(calls.filter(call=>call.method==='POST').length,2);
});

test('paired checkpoints are readable and mutations retain revision and draft guards',async t=>{
 const {calls}=mockService(t,{productionRevision:7});
 await invoke('read_project',{section:'checkpoints'});
 assert(calls.some(call=>call.path==='/api/checkpoints'&&call.method!=='POST'));
 await invoke('update_project',{operation:'checkpoints/create',expectedRevision:7,data:{label:'锁定的标题版本'}});
 const saved=calls.find(call=>call.method==='POST'&&call.path==='/api/checkpoints/create');
 assert.equal(saved.body.label,'锁定的标题版本');assert.equal(saved.body.expectedRevision,7);
 await invoke('update_project',{operation:'checkpoints/restore',expectedRevision:7,data:{id:'backup-id'}});
 assert(calls.some(call=>call.method==='POST'&&call.path==='/api/checkpoints/restore'&&call.body.id==='backup-id'));
 await assert.rejects(invoke('update_project',{operation:'checkpoints/create',expectedRevision:8,data:{}}),/版本已变化/);
});

test('studio receipts require user evidence and derivatives keep independent base and edition revisions',async t=>{
 const {calls}=mockService(t);
 await assert.rejects(invoke('update_project',{operation:'production/studio/still-review',expectedRevision:7,data:{basis:'test'}}),/用户明确确认/);
 await assert.rejects(invoke('update_project',{operation:'production/studio/edition-approve',expectedRevision:7,data:{expectedEditionRevision:4,basis:'test'}}),/用户明确确认/);
 await invoke('update_project',{operation:'production/studio/edition-approve',expectedRevision:7,data:{expectedEditionRevision:4,expectedCutRevision:13,userConfirmed:true,id:'fixture',basis:'明确原话'}});
 const write=calls.findLast(c=>c.method==='POST');assert.equal(write.path,'/api/production/studio/edition-approve');
 assert.equal(write.body.expectedRevision,4);assert.equal(write.body.expectedPlanRevision,7);assert.equal(write.body.expectedCutRevision,13);
 assert.equal(write.body.basis,'明确原话');assert.equal(write.body.actor,undefined);assert.equal(write.body.userConfirmed,undefined);
});

test('director packets are scoped, reports preserve actor and cloud calls and adoption stay in the workbench',async t=>{
 const {calls}=mockService(t);
 const operation='production/studio/director';
 await invoke('read_project',{section:'director',query:'id-a',sceneId:'s/1'});
 assert.equal(calls.at(-1).query,'?sceneId=s%2F1&taskId=id-a');
 await invoke('read_project',{section:'render-lab',sceneId:'s/1'});
 assert.equal(calls.at(-1).path,'/api/production/studio/render-lab');
 for(const action of ['adopt','share','withdraw','astra'])await assert.rejects(invoke('update_project',{operation,expectedRevision:7,data:{action,actor:'user'}}),/仅|用户/);
 await invoke('update_project',{operation,expectedRevision:7,data:{action:'report',version:2,cutRevision:13,actor:'user'}});
 assert.equal(calls.at(-1).body.actor,'codex');
 assert.equal(calls.at(-1).body.cutRevision,13);
 assert.equal(calls.filter(r=>r.method==='POST').length,1);
});
