import {fileDigest} from './segment-reviews';
import {z} from 'zod';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,copyFile,stat,unlink} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import type {Router} from 'express';
import {runtimeCommand} from './runtime-paths';
import {RenderLane} from './render-lane';
const exec=promisify(execFile),queues=new Map<string,Promise<unknown>>();
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const digest=fileDigest;
const safeId=z.string().uuid(),hash=z.string().regex(/^[a-f0-9]{64}$/),revision=z.number().int().nonnegative();
const crop=z.object({fit:z.enum(['contain','cover']).default('contain'),x:z.number().min(0).max(1).default(.5),y:z.number().min(0).max(1).default(.5),scale:z.number().min(.25).max(5).default(1)}).strict();
export const editionSettingsSchema=z.object({
  format:z.enum(['landscape','portrait','square']),presentation:z.enum(['presenter','faceless']),
  scenes:z.array(z.object({sceneId:z.string().min(1).max(200),crop:crop.default({fit:'contain',x:.5,y:.5,scale:1}),hiddenObjectIds:z.array(z.string().min(1).max(200)).max(100).default([]),
    objectAdjustments:z.record(z.string().min(1).max(200),z.object({x:z.number().min(-1).max(1),y:z.number().min(-1).max(1),scale:z.number().min(.1).max(6)}).strict()).optional()}).strict()).max(2000),
  subtitleSafe:z.object({left:z.number().min(0).max(.3),right:z.number().min(0).max(.3),top:z.number().min(0).max(.3),bottom:z.number().min(0).max(.3)}).strict().default({left:.07,right:.07,top:.07,bottom:.1}),
}).strict();
export type EditionSettings=z.infer<typeof editionSettingsSchema>;
const segment=z.object({sceneId:z.string().min(1),startMs:z.number().finite().nonnegative(),endMs:z.number().finite().positive()}).strict().refine(s=>s.endMs>s.startMs,'旁白分段需要正时长');
const narration=z.object({fileName:z.string().regex(/^audio-[a-f0-9-]+\.[A-Za-z0-9]+$/),sha256:hash,durationMs:z.number().positive(),segments:z.array(segment).max(2000).optional()}).strict();
export type EditionNarration=z.infer<typeof narration>;
const renderRecord=z.object({id:safeId,status:z.enum(['rendering','done','failed','cancelled']),sourceKey:hash,configRevision:revision,planRevision:revision,cutRevision:revision,createdAt:z.string(),url:z.string().optional(),sha256:hash.optional(),pictureHash:hash.optional(),error:z.string().optional(),durationFrames:z.number().int().positive(),width:z.number().int().positive(),height:z.number().int().positive()}).strict();
const approval=z.object({renderId:safeId,sha256:hash,sourceKey:hash,at:z.string(),basis:z.string().trim().min(1).max(8000)}).strict();
const editionSchema=z.object({id:safeId,name:z.string().trim().min(1).max(200),configRevision:revision,settings:editionSettingsSchema,narration:narration.optional(),renders:z.array(renderRecord),approved:approval.optional(),approvals:z.array(approval).optional()}).strict();
const envelopeSchema=z.object({schemaVersion:z.literal(1),revision,editions:z.array(editionSchema)}).strict();
export type Edition=z.infer<typeof editionSchema>;
type Envelope=z.infer<typeof envelopeSchema>;
type Context=any;
export const editionDimensions=(format:EditionSettings['format'])=>format==='portrait'?{width:1080,height:1920}:format==='square'?{width:1080,height:1080}:{width:1920,height:1080};
export function editionTiming(c:Context,voice?:EditionNarration){
  const ranges=c.segmentReviews as {sceneId:string;from:number;end:number}[];
  if(!ranges?.length)throw Error('请先准备有词序的完整分镜');
  if(voice?.segments){
    if(voice.segments.length!==ranges.length||voice.segments.some((s,i)=>s.sceneId!==ranges[i].sceneId))throw Error('替代旁白需要按原词序为每一镜提供时间段');
    let previousEnd=0;for(const s of voice.segments){if(s.startMs<previousEnd||s.endMs>voice.durationMs+1)throw Error('替代旁白时间段重叠或超过录音时长');previousEnd=s.endMs;}
  }else if(voice&&Math.abs(voice.durationMs-c.props.duration*1000/30)>1000/30)throw Error('替代旁白时长不同，请为每一镜填写实际录音起止毫秒');
  let offset=0;
  return ranges.map((range,i)=>{const v=voice?.segments?.[i],duration=v?Math.max(1,Math.round((v.endMs-v.startMs)*30/1000)):range.end-range.from;
    const result={sceneId:range.sceneId,sourceFrom:range.from,sourceDuration:range.end-range.from,from:offset,duration,...(v?{audioStartMs:v.startMs,audioEndMs:v.endMs}:{})};offset+=duration;return result;});
}
async function atomic(file:string,data:unknown){const temp=file+'.'+randomUUID()+'.tmp';try{await writeFile(temp,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});await rename(temp,file);}finally{await unlink(temp).catch(()=>undefined);}}
async function serial<T>(key:string,operation:()=>Promise<T>):Promise<T>{const previous=queues.get(key)??Promise.resolve(),current=previous.catch(()=>undefined).then(operation);queues.set(key,current);try{return await current;}finally{if(queues.get(key)===current)queues.delete(key);}}
export function createEditionStore(dir:string){
  const file=path.join(dir,'editions','editions.json');
  const read=async():Promise<Envelope>=>{try{return envelopeSchema.parse(JSON.parse(await readFile(file,'utf8')));}catch(error:any){if(error.code==='ENOENT')return{schemaVersion:1,revision:0,editions:[]};throw error;}};
  const mutate=async<T>(expected:number|undefined,fn:(state:Envelope)=>T|Promise<T>)=>serial(file,async()=>{const state=await read();if(expected!==undefined&&expected!==state.revision)throw Error('派生版本已更新，请刷新后重试');const result=await fn(state);state.revision++;envelopeSchema.parse(state);await mkdir(path.dirname(file),{recursive:true});await atomic(file,state);return result;});
  return{read,mutate,recover:async()=>{if(!(await read()).editions.some(e=>e.renders.some(r=>r.status==='rendering')))return;await mutate(undefined,state=>{for(const edition of state.editions)for(const render of edition.renders)if(render.status==='rendering'){render.status='failed';render.error='上次派生渲染已中断，可重试；已有文件和审批保留。';}});}};
}
export function editionCompositionSource(root:string,props:any,imports:string,renderers:string,moduleImports:string,moduleRenderers:string){
  const size=editionDimensions(props.edition.settings.format);
  return `import React from 'react';import {Composition,registerRoot} from 'remotion';import {EditionProgram} from ${JSON.stringify(path.join(root,'workbench-local/EditionProgram.tsx'))};\n${imports}\n${moduleImports}\nconst Program=p=><EditionProgram {...p} componentRenderers={[${renderers}]} sceneRenderers={[${moduleRenderers}]}/>;registerRoot(()=><Composition id="Production" component={Program} width={${size.width}} height={${size.height}} fps={30} durationInFrames={${props.duration}} defaultProps={${JSON.stringify(props)}}/>);`;
}
export async function prepareEditionNarration(dir:string,voice:EditionNarration,timing:ReturnType<typeof editionTiming>,output:string,runExec:typeof exec){
  const input=path.join(dir,'editions',voice.fileName);if(await digest(input)!==voice.sha256)throw Error('替代旁白文件已变化，请重新保存版本');
  if(!voice.segments){await copyFile(input,output);return;}
  const filters=timing.map((s,i)=>`[0:a:0]atrim=start=${s.audioStartMs!/1000}:end=${s.audioEndMs!/1000},asetpts=PTS-STARTPTS,aresample=48000,apad,atrim=duration=${s.duration/30}[a${i}]`);
  filters.push(timing.map((_,i)=>`[a${i}]`).join('')+`concat=n=${timing.length}:v=0:a=1[out]`);
  await runExec(runtimeCommand('ffmpeg'),['-v','error','-i',input,'-filter_complex',filters.join(';'),'-map','[out]','-c:a','pcm_s16le',output]);
  if(await digest(input)!==voice.sha256)throw Error('替代旁白在准备期间已变化，请重试');
}
const saveRequest=z.object({expectedRevision:revision,expectedPlanRevision:revision,expectedCutRevision:revision,id:safeId.optional(),name:z.string().trim().min(1).max(200),format:editionSettingsSchema.shape.format,presentation:editionSettingsSchema.shape.presentation,scenes:editionSettingsSchema.shape.scenes,subtitleSafe:editionSettingsSchema.shape.subtitleSafe,narration:z.object({path:z.string().min(1),segments:z.array(segment).optional()}).strict().nullable().optional()}).strict();
export async function installEditionRoutes(options:{router:Router;root:string;projectDir:string;context:()=>Promise<Context>;render:(c:Context,task:any,persist:()=>Promise<any>,ticket:ReturnType<RenderLane['reserve']>)=>Promise<void>;lane:RenderLane;verifyPreview:(revision:number)=>Promise<void>;assertEditable:()=>Promise<void>;notify:()=>void;enforce:(c:Context)=>Promise<void>}){
  const{router,root,projectDir,context,render,lane}=options,dir=path.join(projectDir,'production'),store=createEditionStore(dir);
  await store.recover();
  const rendererHash=async()=>sha((await Promise.all(['EditionProgram.tsx','studio-editions.ts'].map(f=>readFile(path.join(root,'workbench-local',f),'utf8')))).join('\n'));
  const sourceKey=async(c:Context,edition:Edition)=>sha(JSON.stringify({version:1,key:c.key,plan:c.plan.revision,cut:c.cut.revision,preview:c.cut.preview,settings:edition.settings,narration:edition.narration??null,renderer:await rendererHash()}));
  const checkExpected=(c:Context,data:{expectedPlanRevision:number;expectedCutRevision:number})=>{if(c.plan.revision!==data.expectedPlanRevision||c.cut.revision!==data.expectedCutRevision)throw Error('主工程已更新，请刷新派生设置');};
  const assertReady=(c:Context)=>{if(!c.props||c.resolved.stale||c.resolved.issues.length||!c.cut.preview||c.cut.preview.revision!==c.cut.revision)throw Error(c.programError||'请先准备当前版本的粗剪和完整分镜');if(!c.props.scenePrograms?.length||c.props.scenePrograms.length!==c.plan.scenes.length)throw Error('派生版本需要每一镜都有独立画面实现');};
  const response=async()=>{const[c,state]=await Promise.all([context(),store.read()]);const editions=await Promise.all(state.editions.map(async edition=>{const key=await sourceKey(c,edition);const approved=edition.approved&&edition.renders.find(r=>r.id===edition.approved!.renderId&&r.status==='done'&&r.configRevision===edition.configRevision&&r.sourceKey===key&&r.sha256===edition.approved!.sha256);let approvedCurrent=!!approved;if(approved){try{const match=/^\/production-media\/renders\/([a-f0-9-]+)\/review\.mp4$/.exec(approved.url??'');approvedCurrent=!!match&&await digest(path.join(dir,'renders',match[1],'review.mp4'))===approved.sha256;if(edition.narration)approvedCurrent&&=await digest(path.join(dir,'editions',edition.narration.fileName))===edition.narration.sha256;}catch{approvedCurrent=false;}}return{...edition,currentSourceKey:key,approvedCurrent};}));return{...state,editions,planRevision:c.plan.revision,cutRevision:c.cut.revision,scenes:c.segmentReviews?.map((s:any)=>({id:s.sceneId,title:s.title??c.plan.scenes.find((x:any)=>x.id===s.sceneId)?.title??s.sceneId,from:s.from,end:s.end,objects:(c.sceneEditors?.[s.sceneId]?.objects??[]).filter((o:any)=>o.canvas?.transform).map((o:any)=>({id:o.id,label:o.label}))}))??[]};};
  router.get('/studio/editions',async(_req,res,next)=>{try{res.json(await response());}catch(error){next(error);}});
  router.post('/studio/edition-save',async(req,res,next)=>{
    let createdFile:string|undefined;
    try{
      const data=saveRequest.parse(req.body);await options.assertEditable();const c=await context();checkExpected(c,data);assertReady(c);
      const settings=editionSettingsSchema.parse({format:data.format,presentation:data.presentation,scenes:data.scenes,subtitleSafe:data.subtitleSafe});
      for(const shot of settings.scenes){
        const available=c.sceneEditors?.[shot.sceneId]?.objects??[];
        for(const id of Object.keys(shot.objectAdjustments??{}))if(!available.some((o:any)=>o.id===id&&o.canvas?.transform))throw Error('该镜头没有这个可调整物件：'+id);
      }
      if(settings.scenes.length!==c.plan.scenes.length||settings.scenes.some((s,i)=>s.sceneId!==c.plan.scenes[i].id))throw Error('派生分镜必须保留本工程的场景和词序');
      let voice:EditionNarration|undefined;
      if(data.narration){
        if(!path.isAbsolute(data.narration.path))throw Error('替代旁白需要完整本地路径');const source=await stat(data.narration.path);if(!source.isFile()||source.size===0)throw Error('替代旁白为空');
        const extension=path.extname(data.narration.path);if(!/^\.(wav|mp3|m4a|aac|flac|ogg|opus|aiff|aif|mp4|mov|mkv|webm)$/i.test(extension))throw Error('请选择真实旁白音频');
        const fileName='audio-'+randomUUID()+extension;await mkdir(path.join(dir,'editions'),{recursive:true});createdFile=path.join(dir,'editions',fileName);await copyFile(data.narration.path,createdFile);
        const{stdout}=await exec(runtimeCommand('ffprobe'),['-v','error','-show_entries','stream=codec_type:format=duration','-of','json',createdFile]);const probe=JSON.parse(stdout);if(!probe.streams?.some((s:any)=>s.codec_type==='audio'))throw Error('替代旁白缺少音轨');
        voice=narration.parse({fileName,sha256:await digest(createdFile),durationMs:Number(probe.format?.duration)*1000,...(data.narration.segments?{segments:data.narration.segments}:{})});editionTiming(c,voice);
      }
      await store.mutate(data.expectedRevision,async state=>{const previous=data.id?state.editions.find(e=>e.id===data.id):undefined;if(data.id&&!previous)throw Error('派生版本不存在');
        checkExpected(await context(),data);
        const next:Edition={id:previous?.id??randomUUID(),name:data.name,configRevision:(previous?.configRevision??0)+1,settings,renders:previous?.renders??[],...(previous?.approvals?{approvals:previous.approvals}:{}),...(previous?.approved?{approved:previous.approved}:{}),...(voice?{narration:voice}:data.narration===undefined&&previous?.narration?{narration:previous.narration}:{})};
        editionTiming(c,next.narration);if(previous)state.editions[state.editions.indexOf(previous)]=next;else state.editions.push(next);
      });createdFile=undefined;options.notify();res.json(await response());
    }catch(error){next(error);}finally{if(createdFile)await unlink(createdFile).catch(()=>undefined);}
  });
  router.post('/studio/edition-render',async(req,res,next)=>{
    let ticket:ReturnType<RenderLane['reserve']>|undefined;
    try{
      const data=z.object({id:safeId,expectedRevision:revision,expectedPlanRevision:revision,expectedCutRevision:revision}).strict().parse(req.body);
      await options.assertEditable();ticket=lane.reserve();const c=await context();checkExpected(c,data);assertReady(c);await options.enforce(c);await options.verifyPreview(c.cut.revision);
      const state=await store.read();if(state.revision!==data.expectedRevision)throw Error('派生版本已更新，请刷新');const edition=state.editions.find(e=>e.id===data.id);if(!edition)throw Error('派生版本不存在');
      const key=await sourceKey(c,edition),timing=editionTiming(c,edition.narration),size=editionDimensions(edition.settings.format),duration=timing.at(-1)!.from+timing.at(-1)!.duration;
      const record:z.infer<typeof renderRecord>={id:ticket.id,status:'rendering',sourceKey:key,configRevision:edition.configRevision,planRevision:c.plan.revision,cutRevision:c.cut.revision,createdAt:new Date().toISOString(),durationFrames:duration,...size};
      await store.mutate(data.expectedRevision,envelope=>{envelope.editions.find(e=>e.id===edition.id)!.renders.push(record);});
      const owned=ticket;ticket=undefined;
      const task:any={id:owned.id,kind:'edition',edition:{settings:edition.settings,timing},editionNarration:edition.narration,from:0,end:duration,key:c.key,pendingMaterials:c.plan.requests.some((r:any)=>r.status==='missing'),sourceAssetUrl:c.cut.asset.url,progress:0,status:'rendering',checkCurrent:async()=>{
        owned.check();const[current,latest]=await Promise.all([context(),store.read()]);const selected=latest.editions.find(e=>e.id===edition.id);if(!selected||selected.configRevision!==edition.configRevision||await sourceKey(current,selected)!==key)throw Error('主工程或派生设置已更新，本次结果不采用');await options.verifyPreview(current.cut.revision);if(selected.narration&&await digest(path.join(dir,'editions',selected.narration.fileName))!==selected.narration.sha256)throw Error('替代旁白已变化');owned.check();
      }};
      const persist=async()=>{await store.mutate(undefined,envelope=>{const selected=envelope.editions.find(e=>e.id===edition.id),saved=selected?.renders.find(r=>r.id===record.id);if(!saved)throw Error('派生渲染记录已丢失');Object.assign(saved,{status:task.status,...(task.error?{error:task.error}:{}),...(task.url?{url:task.url}:{}),...(task.sha256?{sha256:task.sha256}:{}),...(task.pictureHash?{pictureHash:task.pictureHash}:{})});});options.notify();};
      void (async()=>{try{await render(c,task,persist,owned);}catch(error:any){task.status=owned.signal.aborted?'cancelled':'failed';task.error=error.message;await persist();}finally{owned.release();}})().catch(error=>console.error('派生状态保存失败',error));
      options.notify();res.json(await response());
    }catch(error){ticket?.release();next(error);}
  });
  router.post('/studio/edition-approve',async(req,res,next)=>{
    try{
      const data=z.object({id:safeId,renderId:safeId,sha256:hash,expectedRevision:revision,expectedPlanRevision:revision.optional(),expectedCutRevision:revision.optional(),basis:z.string().trim().min(1).max(8000)}).strict().parse(req.body);await options.assertEditable();
      await store.mutate(data.expectedRevision,async state=>{const edition=state.editions.find(e=>e.id===data.id),render=edition?.renders.find(r=>r.id===data.renderId);if(!edition||!render||render.status!=='done'||!render.url||render.sha256!==data.sha256)throw Error('请指定已经看过的派生成片 id 和文件哈希');
        const c=await context();if((data.expectedPlanRevision!==undefined&&data.expectedPlanRevision!==c.plan.revision)||(data.expectedCutRevision!==undefined&&data.expectedCutRevision!==c.cut.revision))throw Error('工程或粗剪已更新，请重新读取');assertReady(c);await options.enforce(c);if(c.plan.requests.some((request:any)=>request.status==='missing'))throw Error('派生版仍有素材待补，请完成后重新审阅');if(c.cut.input&&c.cut.input.timing!=='verified')throw Error('请先按正式录音校准词时间，再确认派生成片');
        if(render.sourceKey!==await sourceKey(c,edition)||render.configRevision!==edition.configRevision)throw Error('派生成片已过期，请重新生成并审阅');
        const match=/^\/production-media\/renders\/([a-f0-9-]+)\/review\.mp4$/.exec(render.url);if(!match||await digest(path.join(dir,'renders',match[1],'review.mp4'))!==data.sha256)throw Error('派生成片文件已变化，请重新审阅');
        if(edition.narration&&await digest(path.join(dir,'editions',edition.narration.fileName))!==edition.narration.sha256)throw Error('替代旁白文件已变化');
        await options.verifyPreview(c.cut.revision);if(await sourceKey(await context(),edition)!==render.sourceKey)throw Error('主工程在确认期间已更新，请重新审阅');edition.approved={renderId:data.renderId,sha256:data.sha256,sourceKey:render.sourceKey,at:new Date().toISOString(),basis:data.basis};edition.approvals=[...(edition.approvals??[]),edition.approved];
      });options.notify();res.json(await response());
    }catch(error){next(error);}
  });
  return store;
}
