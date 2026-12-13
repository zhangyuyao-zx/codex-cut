import {readFile, realpath, access, lstat} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve, dirname,basename,isAbsolute} from 'node:path';
import {createReadStream} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createInterface} from 'node:readline';
const exec = promisify(execFile);
const pluginRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const configuredRoot=process.env.CODEX_CUT_ROOT || JSON.parse(await readFile(resolve(pluginRoot,'local-config.json'),'utf8')).workbenchRoot;
const base='http://127.0.0.1:4340';
const root=await realpath(configuredRoot);
const {projectDirectory,canonicalPath}=await import(pathToFileURL(resolve(root,'workbench-local/project-location.mjs')).href);
const {AUTHORING_GATE_VERSION}=await import(pathToFileURL(resolve(root,'workbench-local/production-policy.mjs')).href);
const {sceneReferenceStudy}=await import(pathToFileURL(resolve(root,'tools/dots-production/studio/reference.mjs')).href);
export function productionRuntimeStatus(health){
 const actual=health.productionAuthoringGateVersion??0,expected=AUTHORING_GATE_VERSION;
 return {actual,expected,compatibleWithNewWorkflow:actual>=expected,
  nextAction:actual>=expected?'按当前工程保存的协议继续。':'运行进程尚未加载新版制作入口；当前旧工程可继续。新建制作前在任务停止且编辑已保存后更新服务，勿打断在途影片。'};
}
const productionOps=['scenes','parameters','rebase','request','feedback','resolve-feedback','undo','cancel-render','visual-asset','style-pack','follow-style','storyboard','visual-review','animation-templates/save','animation-templates/preview','animation-templates/apply','editor/command','editor/undo','editor/redo','event-edit','soundtrack'];
const studioOps=['director','render-lab','upload','shots','scene','evidence-capture','evidence-apply','still','still-review','mix','mix-picture','mix-bind','delivery','delivery-event','edition-save','edition-render','edition-approve'];
productionOps.push(...studioOps.map(name=>'studio/'+name));
const cutOps=['script','narration/replace','import','ranges','clips','split','transcript','transcribe','render','undo'];
const checkpointOps=['create','verify','restore'];
const libraryOps=['reference','reference-prepare','reference-analysis','asset','asset-preview','asset-review','pack','pack-preview','favorite','cancel'];
const operations=[...productionOps.map(x=>'production/'+x),...cutOps.map(x=>'cut/'+x),...libraryOps.map(x=>'visual-library/'+x),...checkpointOps.map(x=>'checkpoints/'+x)];
const obj=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const str={type:'string',minLength:1}; const rev={type:'integer',minimum:0};
const memberId={type:'string',pattern:'^[a-z0-9][a-z0-9_-]{0,63}$'};
const memberVersion={type:'string',pattern:'^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$'};
const member=obj({id:memberId,version:memberVersion},['id','version']);
export const tools=[
 {name:'workbench_status',description:'Check this machine’s configured Codex Cut workbench and running service. Does not start it or modify a project.',inputSchema:obj({}),annotations:{readOnlyHint:true}},
 {name:'open_workbench',description:'Start/reuse the existing local workbench and return its URL. Open that URL in the Codex browser panel. Never imports or resets a project.',inputSchema:obj({}),annotations:{readOnlyHint:false,destructiveHint:false}},
 {name:'read_project',description:'Read project state, storyboard, visual resources, saved animations or references. Scoped production includes actual narration, local word timings and referenceStudy: the selected shot video, source implementation and adaptation guidance. animations reads the existing saved-animation catalog with cue definitions. visual-asset/style-pack require member:{id,version} (or id and version). library contains new ready assets/packs; component is historical compatibility. checkpoints reads paired code/project backups and task status. Studio reads pre-animation stills, sentence playback, evidence, references, sound mixes and exact delivery receipts. Editions reads separately versioned renditions. Director reads current plans, prior lessons, pending review tasks and reference briefs; query=task UUID returns the exact media packet. render-lab reads the render queue and outputs. Read summary before edits.',inputSchema:obj({section:{type:'string',enum:['summary','cut','production','library','component','visual-library','visual-asset','style-pack','references','storyboard','studio','director','render-lab','editions','animations','checkpoints']},sceneId:str,query:{type:'string'},componentId:str,member,id:memberId,version:memberVersion}),annotations:{readOnlyHint:true}},
 {name:'update_project',description:'Apply an allowlisted revision-checked change. Read expectedRevision from the same domain: cut, production, or visual-library. Production edits preserve user drafts/locks; library writes do not replace local drafts. Asset visual/reuse checks are receipts, not user acceptance; ready status is selected only by the user in the workbench. checkpoints/create names a paired saved version; verify/restore use its id, and restore always creates a new copy. Checkpoint operations use production revision. production/studio/director creates tasks and accepts timestamped reports only after actual audiovisual inspection. production/studio/upload copies an explicit file. production/studio/render-lab manages render jobs. No arbitrary HTTP/shell commands.',inputSchema:obj({operation:{type:'string',enum:operations},expectedRevision:rev,data:{type:'object'}},['operation','expectedRevision','data']),annotations:{readOnlyHint:false,destructiveHint:true}},
 {name:'render_segment',description:'Render one authored visual paragraph with narration. Dots schema 2 requires explicit user approval of its current static design image first; see WORKFLOW studio frame/approve-frame. Returns a background task; poll read_project. Does not approve the video.',inputSchema:obj({sceneId:str,expectedRevision:rev},['sceneId','expectedRevision']),annotations:{readOnlyHint:false,destructiveHint:false}},
 {name:'approve_segment',description:'Record the USER’s explicit acceptance of this exact rendered version. Never use for self-review, inferred approval, tests on the real project, or approval of a plan instead of its movie.',inputSchema:obj({sceneId:str,key:str,renderId:str,userConfirmed:{type:'boolean',const:true}},['sceneId','key','renderId','userConfirmed']),annotations:{readOnlyHint:false,destructiveHint:false}},
 {name:'assemble_video',description:'Assemble all currently approved paragraphs without regenerating their pictures, with the current continuous mastered soundtrack or original cut audio. Requires all paragraphs current and approved. Final film still needs user review.',inputSchema:obj({expectedRevision:rev},['expectedRevision']),annotations:{readOnlyHint:false,destructiveHint:false}},
];
async function json(path, options={}){
 const response=await fetch(base+path,{...options,redirect:'error',signal:AbortSignal.timeout(options.method==='POST'?180000:15000)});
 const data=await response.json().catch(()=>{throw Error('工作台返回了非 JSON 响应，请检查本地服务');});
 if(!response.ok) throw Error(data.error || `工作台请求失败 ${response.status}`);
 return data;
}
async function healthy(){
 const h=await json('/api/health');
 if(h.appId!=='codex-local-video-workbench' || !h.ready || await realpath(h.root)!==root) throw Error('4340 端口不是配置的就绪工作台；不会操作其他项目');
 const expected=projectDirectory(root);
 if(typeof h.projectDir!=='string'||canonicalPath(h.projectDir)!==expected)throw Error('当前工程与所选目录不一致：实际 '+(h.projectDir||'未知（旧服务需更新）')+'，预期 '+expected+'；未执行操作');
 return h;
}
function summary(c,h){return {workbenchRoot:root,projectDir:h.projectDir,contentId:h.contentId??null,projectName:h.projectName??null,url:base,productionRuntime:productionRuntimeStatus(h),revision:c.plan.revision,cutRevision:c.cut.revision,asset:c.cut.asset,selection:c.selection,capabilities:c.capabilities,soundtrackStatus:c.soundtrackStatus,editorSnapshot:c.editorSnapshot,editorHistory:c.editorHistory,stylePackInfo:c.stylePackInfo,durationMs:c.resolved.durationMs,issues:c.resolved.issues,stale:c.resolved.stale,programError:c.programError,timelineEvents:c.timelineEvents,assemblyReady:c.assemblyReady,authoring:c.authoring,authoringReviews:c.authoringReviews,authoringDelivery:c.authoringDelivery,scenes:c.plan.scenes.map(s=>({id:s.id,title:s.title,intent:s.intent,implemented:!!s.program,design:c.designStatus[s.id]})),segmentReviews:c.segmentReviews,requests:c.plan.requests,feedback:c.plan.feedback,job:c.job,previousReview:c.previousReview};}
// Keep speech beside the scene's existing beats; never infer timing from character count.
export function sceneNarration(context,sceneId){
 const scene=context.resolved?.scenes?.find(s=>s.id===sceneId);
 const from=scene?.startMs,to=scene?.endMs;
 if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||!Array.isArray(context.resolved?.words))return {available:false,reason:'本段缺当前口播词时间，先定位实际声音；不能按段落长度均分动作'};
 const selected=context.resolved.words.filter(w=>w.startMs>=from&&w.startMs<to);
 if(!selected.length||selected.some(w=>typeof w.sourceId!=='string'||!Number.isFinite(w.endMs)||w.endMs<w.startMs))return {available:false,reason:'本段口播词时间不完整，先核对实际声音与转写'};
 const startFrame=Math.round(from*30/1000);
 const words=selected.map(w=>({
  id:w.sourceId,text:w.text,atMs:w.startMs-from,endMs:w.endMs-from,
  frame:Math.round(w.startMs*30/1000)-startFrame,endFrame:Math.round(w.endMs*30/1000)-startFrame,
 }));
 return {available:words.length>0,text:words.map(w=>w.text).join(''),durationMs:to-from,
  timebase:'scene-local; frames at 30fps',timing:context.cut?.input?.timing??'verified',words,
  note:context.cut?.input&&context.cut.input.timing!=='verified'?'当前为临时词时间，按正式旁白校准后再确认视频。':'从实际口播的意思推进安排本段可见变化；现有 resolved.beats 是已绑定动作，不代表讲述已完整覆盖。原速听看后判断声画节奏。'};
}
async function context(sceneId){return json(sceneId?'/api/production/context?sceneId='+encodeURIComponent(sceneId):'/api/production');}
const isStudioDecision=(path,data)=>path==='production/studio/still-review'||path==='production/studio/edition-approve'||(path==='production/studio/delivery-event'&&data.status==='accepted');
async function mutate(path,data,{domain='production'}={}){
 const identity=await healthy();
 const c=await context();
 if(domain!=='library'&&c.selection?.hasUnsavedChanges) throw Error('工作台有未保存修改；请先让用户保存或放弃草稿，再继续');
 if(domain==='library'){const library=await json('/api/visual-library');if(data.expectedRevision!==library.revision)throw Error('资产库版本已变化，请重新读取 visual-library');}
 else if(domain==='cut'){const cutState=await json('/api/cut');if(data.expectedRevision!==cutState.revision)throw Error('粗剪版本已变化，请重新读取');}
 else if(data.expectedRevision!==undefined && data.expectedRevision!==c.plan.revision &&
   !(['production/editor/command','production/editor/undo','production/editor/redo'].includes(path) && data.expectedRevision<c.plan.revision)) throw Error('制作版本已变化，请重新读取');
 const {token}=await json('/api/bootstrap');
 const current=await healthy();
 if(current.projectDir!==identity.projectDir)throw Error('操作期间活动工程发生变化，请重新读取');
 if(isStudioDecision(path,data)){
   if(data.userConfirmed!==true)throw Error('需要用户明确确认此图片、反馈或交付版本，并提供具体原话');
   const {userConfirmed,...fields}=data;data=fields;
 }
 if(path.startsWith('production/studio/edition-')){
   const {expectedEditionRevision,actor:unusedActor,...rest}=data;
   if(!Number.isSafeInteger(expectedEditionRevision))throw Error('请读取 editions 并提供 expectedEditionRevision');
   data={...rest,expectedPlanRevision:data.expectedRevision,expectedRevision:expectedEditionRevision};
 }
 if(path==='production/studio/upload'){
   if(typeof data.path!=='string'||!isAbsolute(data.path)||!/\.(?:mp4|m4v|webm|mov|png|jpe?g|webp|wav|m4a|mp3|flac|ogg|aac|aiff?|zip|blend)$/i.test(data.path))throw Error('请指定本次授权导入的本地媒体、.blend 或 .zip');
   const st=await lstat(data.path);
   if(!st.isFile()||!st.size||st.size>2*1024**3)throw Error('仅可导入 2GB 内的非空常规文件');
   return json('/api/'+path+'?name='+encodeURIComponent(basename(data.path)),{method:'POST',headers:{'content-type':'application/octet-stream','x-workbench-token':token,'x-workbench-project-dir':encodeURIComponent(identity.projectDir)},body:createReadStream(data.path),duplex:'half'});
 }
 const output=await json('/api/'+path,{method:'POST',headers:{'content-type':'application/json','x-workbench-token':token,'x-workbench-project-dir':encodeURIComponent(identity.projectDir)},body:JSON.stringify(data)});
 return output.plan?summary(output,identity):domain==='library'?{...output,projectSelection:c.selection}:output;
}
function validateValue(schema,value,key){
 if(schema.type==='string'&&(typeof value!=='string'||(schema.minLength&&!value.trim())||(schema.pattern&&!new RegExp(schema.pattern,'u').test(value))))throw Error('字符串参数无效 '+key);
 if(schema.type==='integer'&&(!Number.isSafeInteger(value)||value<(schema.minimum??0)))throw Error('版本参数无效 '+key);
 if(schema.type==='boolean'&&typeof value!=='boolean')throw Error('开关参数无效 '+key);
 if(schema.enum&&!schema.enum.includes(value))throw Error('参数选项无效 '+key);
 if(schema.const!==undefined&&value!==schema.const)throw Error('需要用户明确认可这个版本');
 if(schema.type==='object'){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('对象参数无效 '+key);
  for(const required of schema.required??[])if(!Object.hasOwn(value,required)||value[required]===undefined)throw Error('缺少参数 '+key+'.'+required);
  for(const [name,field] of Object.entries(value)){
   if(schema.additionalProperties===false&&!Object.hasOwn(schema.properties??{},name))throw Error('不支持的参数 '+name);
   if(schema.properties?.[name])validateValue(schema.properties[name],field,key+'.'+name);
  }
 }
}
function validate(name,args){
 const tool=tools.find(tool=>tool.name===name);if(!tool)throw Error('未知工具');
 validateValue(tool.inputSchema,args,'arguments');
 if(name==='read_project'&&['visual-asset','style-pack'].includes(args.section))readMember(args);
 if(name==='update_project'){
  if(args.operation==='production/studio/director'&&!['task','cancel','report','plan','asset','lesson','sound','take-preview'].includes(args.data.action))throw Error('请由用户在导演台选择跨项目经验或独立 API');
  if(Object.hasOwn(args.data,'userConfirmed')&&!isStudioDecision(args.operation,args.data))throw Error('update_project 不能代替用户选定资产或风格包；请由用户在工作台明确选择');
  if(args.operation==='visual-library/asset-review'&&args.data.review?.kind==='accepted')throw Error('资产检查记录只能是 visual/reuse；模型自评不等于用户选定');
 }
}
function readMember(args){
 if(args.member&&(args.id!==undefined||args.version!==undefined))throw Error('member 与独立 id/version 请选择一种写法');
 const selected=args.member??{id:args.id,version:args.version};validateValue(member,selected,'member');return selected;
}
export async function invoke(name,args={}){
 validate(name,args);
 if(name==='workbench_status'){
  await access(resolve(root,'workbench-local/launcher.mjs'));
  try {const health=await healthy();return {running:true,url:base,workbenchRoot:root,projectDir:health.projectDir,contentId:health.contentId??null,health,productionRuntime:productionRuntimeStatus(health)};}catch(e){return {running:false,url:base,workbenchRoot:root,expectedProjectDir:projectDirectory(root),message:e.message};}
 }
 if(name==='open_workbench'){
  await access(resolve(root,'workbench-local/launcher.mjs'));
  await exec(process.execPath,[resolve(root,'workbench-local/launcher.mjs'),'start','--no-open'],{cwd:root,timeout:50000,maxBuffer:1024*1024});
  const health=await healthy();return {url:base,workbenchRoot:root,projectDir:health.projectDir,contentId:health.contentId??null,health,productionRuntime:productionRuntimeStatus(health),next:'在 Codex 浏览器面板打开 url；先核对工程目录和内容编号，不自动导入新素材。'};
 }
 const identity=await healthy();
 if(name==='read_project'){
  if(args.section==='director'||args.section==='render-lab'){
    if(!identity.directorWorkflowVersion)throw Error('正在运行的服务需要更新到 0.7.0');
    const params=new URLSearchParams();
    if(args.sceneId)params.set('sceneId',args.sceneId);
    if(args.section==='director'&&args.query)params.set('taskId',args.query);
    return json('/api/production/studio/'+args.section+'?'+params);
  }
  if(args.section==='studio'){const query=new URLSearchParams();if(args.sceneId)query.set('sceneId',args.sceneId);if(args.query)query.set('query',args.query);return json('/api/production/studio?'+query);}
  if(args.section==='editions')return json('/api/production/studio/editions');
  if(args.section==='checkpoints')return json('/api/checkpoints');
  if(args.section==='animations')return json('/api/production/animation-templates');
  if(args.section==='storyboard'){await healthy();return json('/api/production/storyboard');}
  if(args.section==='cut')return json('/api/cut');
  if(args.section==='visual-asset'||args.section==='style-pack'){
   const selected=readMember(args);return json('/api/visual-library/'+(args.section==='visual-asset'?'asset/':'pack/')+encodeURIComponent(selected.id)+'/'+encodeURIComponent(selected.version));
  }
  if(['library','visual-library','references'].includes(args.section)){
   const d=await json('/api/visual-library'),q=(args.query||'').toLowerCase();
   const matches=item=>JSON.stringify([item.id,item.name,item.description,item.tags,item.coverage,item.analysis?.summary]).toLowerCase().includes(q);
   if(args.section==='references')return {revision:d.revision,references:(d.references??[]).filter(matches),active:d.active};
   if(args.section==='library'){
    const assets=(d.assets??[]).filter(asset=>asset.status==='ready'&&matches(asset)),packs=(d.packs??[]).filter(pack=>pack.status==='ready'&&matches(pack));
    return {revision:d.revision,items:assets,assets,packs,legacySelection:false};
   }
   return {...d,assets:(d.assets??[]).filter(matches),packs:(d.packs??[]).filter(matches),references:(d.references??[]).filter(matches)};
  }
  if(args.section==='component'){if(!args.componentId)throw Error('请提供 componentId');return {...await json('/api/library/detail/'+encodeURIComponent(args.componentId)),legacyCompatibility:true};}
  const c=await context(args.section==='production'?args.sceneId:undefined);
  if(args.section==='production'&&args.sceneId){const scene=c.plan.scenes.find(s=>s.id===args.sceneId);if(!scene)throw Error('段落不存在');return {revision:c.plan.revision,cutRevision:c.cut.revision,selection:c.selection,source:c.plan.source,stylePackInfo:c.stylePackInfo,scene,narration:sceneNarration(c,args.sceneId),referenceStudy:await sceneReferenceStudy({project:identity.projectDir,sceneId:args.sceneId}),resolved:c.resolved.scenes.find(s=>s.id===args.sceneId),editor:c.sceneEditors[args.sceneId],review:c.segmentReviews.find(s=>s.sceneId===args.sceneId),authoring:c.authoring,authoringReviews:c.authoringReviews,authoringDelivery:c.authoringDelivery,requests:c.plan.requests.filter(s=>s.sceneId===args.sceneId),feedback:c.plan.feedback.filter(s=>s.sceneId===args.sceneId)};}
  return args.section==='production'?{...c,projectDir:identity.projectDir,contentId:identity.contentId??null}:summary(c,identity);
 }
 if(name==='update_project'){
  return mutate(args.operation,{...args.data,expectedRevision:args.expectedRevision,...(args.operation.startsWith('production/')?{actor:'codex'}:{})},{domain:args.operation.startsWith('visual-library/')?'library':args.operation.startsWith('cut/')?'cut':'production'});
 }
 if(name==='render_segment')return mutate('production/render',args);
 if(name==='approve_segment'){const {userConfirmed,...request}=args;return mutate('production/approve-sample',request);}
 if(name==='assemble_video')return mutate('production/assemble',args);
 throw Error('未知工具');
}
async function respond(request){
 if(request.id===undefined)return;
 try{
  let result;
  if(request.method==='initialize')result={protocolVersion:request.params?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'codex-cut',version:'0.7.0'}};
  else if(request.method==='ping')result={};
  else if(request.method==='tools/list')result={tools};
  else if(request.method==='tools/call'){
   try{const data=await invoke(request.params.name,request.params.arguments||{});result={content:[{type:'text',text:JSON.stringify(data)}]};}
   catch(e){result={isError:true,content:[{type:'text',text:e.message}]};}
  }else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32601,message:'Method not found'}})+'\n');return;}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');
 }catch(e){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32603,message:e.message}})+'\n');}
}
if(process.argv[2]==='--mcp'){
 const lines=createInterface({input:process.stdin});let queue=Promise.resolve();
 for await(const line of lines){if(!line.trim())continue;try{const req=JSON.parse(line);queue=queue.then(()=>respond(req));}catch{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}})+'\n');}}
 await queue;
}else if(process.argv[2] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{console.log(JSON.stringify(await invoke(process.argv[2],JSON.parse(process.argv[3]||'{}')),null,2));}catch(e){console.error(e.message);process.exitCode=1;}
}
