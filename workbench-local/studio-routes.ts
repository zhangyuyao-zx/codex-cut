import {Router} from 'express';
import {renderLabRoutes} from './render-lab';
import {directorRoutes} from './director-routes';
import {z} from 'zod';
import {createWriteStream} from 'node:fs';
import {copyFile,mkdir,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {describeStoryboardStills,registerStoryboardFrame,reviewStoryboardFrames} from '../tools/dots-production/studio.mjs';
import {captureEvidence,readEvidence,normalizedBox,type Evidence} from './evidence-capture';
import {referenceCatalog,referenceFile,suggestReferences} from './studio-references';
import {initialShots,editableProgram,phraseReview} from './studio-direction';
import {renderMix,type Mix} from './studio-mixer';
import {deliveryEvent,registerDelivery,listRecords} from './studio-deliveries';
import {hash,identity,projectMediaUrl,readOptional,atomicJson} from './studio-files';
import {fileDigest} from './segment-reviews';
import {importSoundtrack} from './production-soundtrack';
import {runtimeCommand} from './runtime-paths';
import type {ProductionStore,Scene} from './production-store';
import type {RenderLane} from './render-lane';
import {saveObjectLayout} from './authored-objects';
const exec=promisify(execFile);
export type StudioOptions={root:string;project:string;store:ProductionStore;lane:RenderLane;context:(sceneId?:string)=>Promise<any>;getCut:()=>Promise<{revision:number}>;guard:()=>Promise<void>;validate:(scenes:Scene[])=>Promise<void>;still:(c:any,frame:number,sceneId:string)=>Promise<string>};
export function studioRoutes(options:StudioOptions){
  const {root,project,store,lane,context,getCut,guard,validate,still}=options;
  const router=Router(),dir=path.join(project,'production');
  router.use('/render-lab',renderLabRoutes(options));
  router.use('/director',directorRoutes(options));
  const light=async()=>({plan:await store.get(),cut:await getCut()});
  const sidecarOnly=new Set(['/still-review','/delivery','/delivery-event','/evidence-capture']);
  const post=(route:string,fn:(c:any,input:any)=>Promise<any>)=>router.post(route,async(req,res,next)=>{
    try{await guard();const c=await (sidecarOnly.has(route)?light():context());if(req.body.expectedRevision!==c.plan.revision)throw Error('工程已更新，请重新读取');
      res.json(await fn(c,req.body));}catch(error){next(error);}
  });
  const fresh=async(c:any)=>{await guard();const latest=await light();if(latest.plan.revision!==c.plan.revision||latest.cut.revision!==c.cut.revision)throw Error('工程在操作期间已更新，请重试');};
  const selected=(c:any,id:string):Scene=>{const scene=c.plan.scenes.find((s:Scene)=>s.id===id);if(!scene)throw Error('请先选择镜头');return scene;};
  const mediaPath=(c:any)=>c.cut.preview?.revision===c.cut.revision?path.join(project,'cut',path.basename(c.cut.preview.provenance?.renderSource?.url??c.cut.preview.url)):undefined;
  router.post('/upload',async(req,res,next)=>{
    const name=String(req.query.name??''),ext=path.extname(name).toLowerCase();
    if(!/^\.(png|jpe?g|webp|mp[34]|m4[av]|wav|aac|flac|ogg|aif|aiff|mov|webm|txt|md|pdf|blend|zip)$/.test(ext)){res.status(400).json({error:'不支持这种素材格式'});return;}
    const file=path.join(dir,'imports',randomUUID()+ext);
    try{await guard();await mkdir(path.dirname(file),{recursive:true});let size=0;
      await pipeline(req,new Transform({transform(chunk,_,done){size+=chunk.length;done(size>2*1024**3?Error('文件超过 2 GB'):null,chunk);}}),createWriteStream(file,{flags:'wx'}));
      if(!size)throw Error('上传文件为空');res.json({path:file,name});
    }catch(e){await unlink(file).catch(()=>{});next(e);}
  });
  router.get('/',async(req,res,next)=>{try{
    const c=await context(),id=String(req.query.sceneId??''),scene=c.plan.scenes.find((s:Scene)=>s.id===id);
    const stills=await describeStoryboardStills(project,await store.get());
    const image=(f:any)=>{
      if(!f)return null;
      const file=path.resolve(dir,f.file),within=path.relative(dir,file);
      return {...f,url:within.startsWith('..'+path.sep)||path.isAbsolute(within)?null:projectMediaUrl(dir,file)};
    };
    const query=String(req.query.query??(scene?phraseReview(c,id).map(s=>s.text).join('')||scene.intent:''));
    const suggestions=query?suggestReferences(query,await referenceCatalog(root,project,c),id):[];
    const layoutId=scene?.program?.moduleId;
    const layout=layoutId&&/^designed-[a-f0-9-]{36}$/.test(layoutId)?await readOptional(path.join(dir,'object-layouts',layoutId+'.json')):null;
    res.json({layout,revision:c.plan.revision,cutRevision:c.cut.revision,stills:stills.map(s=>({...s,frame:image(s.frame),history:s.history.map(image)})),
      phrases:scene?phraseReview(c,id):[],suggestions,mixes:await listRecords(path.join(dir,'mixes'),'mix.json'),deliveries:await listRecords(path.join(dir,'deliveries'),'record.json'),
      evidence:await listRecords<Evidence>(path.join(dir,'evidence'),'source.json')});
  }catch(error){next(error);}});
  router.get('/reference-media/:id',async(req,res,next)=>{try{res.sendFile(await referenceFile(await referenceCatalog(root,project,await context()),String(req.params.id)));}catch(e){next(e);}});
  post('/shots',async(c)=>{
    if(c.plan.scenes.length)throw Error('当前工程已经有镜头，请选择其中一段继续编辑');
    if(!c.cut.asset||!c.resolved.words.length)throw Error('请先导入文稿或有词时间的素材');
    const scenes=initialShots(c.resolved.words,c.cut.input?.sentences);
    await validate(scenes);return store.setScenes(c.plan.revision,{assetUrl:c.cut.asset.url,cutRevision:c.cut.revision},scenes);
  });
  post('/scene',async(c,input)=>{
    const scene=selected(c,input.sceneId);
    const template=editableProgram(scene.title,scene.intent);
    let program:NonNullable<Scene['program']>=scene.program&&(scene.program.moduleId===template.moduleId||input.parameters)?{...scene.program,parameters:{...scene.program.parameters}}:template;
    if(input.objects){
      program={moduleId:await saveObjectLayout(dir,scene.title,input.objects),parameters:{}};
    }else if(input.referenceId){
      const row=(await referenceCatalog(root,project,c)).find(r=>r.id===input.referenceId);
      if(!row)throw Error('镜头参考已变化');
      if(row.program){program={...row.program,parameters:{...row.program.parameters}};delete program.cueBindings;}
      else{const pick=suggestReferences(input.query||scene.intent,[row])[0];program.parameters={...program.parameters,mode:pick?.mode??'focus',referenceId:row.id};}
    }
    if(input.parameters)program.parameters={...program.parameters,...z.record(z.string(),z.json()).parse(input.parameters)};
    const updated={...scene,program};await validate([updated]);await fresh(c);
    return store.setSceneWithRequests(c.plan.revision,updated,c.plan.requests.filter((r:any)=>r.sceneId===scene.id));
  });
  post('/evidence-capture',async(_,input)=>captureEvidence(root,dir,input));
  post('/evidence-apply',async(c,input)=>{
    const scene=selected(c,input.sceneId),doc=await readEvidence(dir,input.evidenceId);
    if(hash.parse(input.sha256)!==doc.sha256)throw Error('原始截图已变化');
    const boxes=input.rects?z.array(normalizedBox).min(1).max(32).parse(input.rects):doc.matches[z.number().int().nonnegative().parse(input.match)]?.rects;
    if(!boxes?.length)throw Error('请在原文中选择命中位置，或直接框选');
    const requestId='evidence-'+createHash('sha256').update(JSON.stringify([scene.id,doc.id])).digest('hex').slice(0,32),name='evidence-'+doc.id+'.png',image=path.join(dir,'evidence',doc.id,'snapshot.png');
    await copyFile(image,path.join(dir,'assets',name));if(await fileDigest(path.join(dir,'assets',name))!==doc.sha256)throw Error('证据素材已变化');
    const program=editableProgram(scene.title,scene.intent,'evidence');
    const parameters={...(scene.program?.moduleId===program.moduleId?scene.program.parameters:program.parameters),mode:'evidence',mediaId:requestId,evidenceId:doc.id,sourceLabel:doc.title||doc.source,imageWidth:doc.width,imageHeight:doc.height,highlightRects:JSON.stringify(boxes)};
    const wordId=input.wordId||scene.startWordId;
    const resolved=c.resolved.scenes.find((s:Scene)=>s.id===scene.id);
    const words=c.resolved.words.filter((w:any)=>w.startMs>=resolved.startMs&&w.startMs<resolved.endMs);
    const anchor=words.find((w:any)=>w.sourceId===wordId||w.legacySourceId===wordId);if(!anchor)throw Error('高亮词不在当前镜头');
    const beats=scene.beats.filter(b=>b.label!=='原文高亮'&&b.wordId!==wordId).concat({wordId:anchor.sourceId,label:'原文高亮'}).sort((a,b)=>words.findIndex((w:any)=>w.sourceId===a.wordId)-words.findIndex((w:any)=>w.sourceId===b.wordId));
    const updated={...scene,beats,program:{...program,parameters}};
    await validate([updated]);await fresh(c);
    const requests=c.plan.requests.filter((r:any)=>r.sceneId===scene.id&&r.id!==requestId);
    return store.setSceneWithRequests(c.plan.revision,updated,[...requests,{id:requestId,sceneId:scene.id,description:doc.title||doc.quote,reason:doc.supports,status:'provided',fileName:name}]);
  });
  post('/still',async(c,input)=>{
    const scene=selected(c,input.sceneId);
    let file=input.path;
    if(!file){const scoped=await context(scene.id),range=scoped.segmentReviews.find((r:any)=>r.sceneId===scene.id);
      if(!range||!scoped.props)throw Error(scoped.programError||'请先完成场景设计与粗剪预览');
      const frame=z.number().int().min(range.from).max(range.end-1).parse(input.frame??Math.max(range.from,range.end-1));
      file=await still(scoped,frame,scene.id);
    }
    await fresh(c);
    return registerStoryboardFrame({project,sceneId:scene.id,file,reason:input.reason||scene.intent,source:input.source||'工作台正式场景静态分镜'});
  });
  post('/still-review',async(c,input)=>{
    const decisions=z.array(z.object({sceneId:identity,sha256:hash,visualKey:hash,decision:z.enum(['approve','revise']),note:z.string().trim().min(1).max(4000).optional()})).min(1).max(2000).parse(input.decisions);
    await fresh(c);return reviewStoryboardFrames({project,basis:z.string().trim().min(1).max(4000).parse(input.basis),decisions});
  });
  post('/mix',async(c,input)=>{
    const frames=Math.round(c.resolved.durationMs*.03);if(!mediaPath(c))throw Error('请先生成当前粗剪预览');
    await fresh(c);return renderMix(dir,input,c.cut.revision,frames,mediaPath(c));
  });
  const getMix=async(c:any,input:any)=>{
    const id=z.uuid().parse(input.id),folder=path.join(dir,'mixes',id),file=path.join(folder,'master.wav'),mix=await readOptional<Mix>(path.join(folder,'mix.json'));
    if(!mix||hash.parse(input.sha256)!==mix.sha256||await fileDigest(file)!==mix.sha256||mix.cutRevision!==c.cut.revision||mix.durationFrames!==Math.round(c.resolved.durationMs*.03))throw Error('混音与当前粗剪或选中版本不一致');
    return {mix,file,folder};
  };
  post('/mix-bind',async(c,input)=>{
    const ticket=lane.reserve();try{const {mix,file}=await getMix(c,input),master=await importSoundtrack(dir,file,c.cut.revision,mix.durationFrames);
      await fresh(c);return store.setSoundtrack(c.plan.revision,master);}finally{ticket.release();}
  });
  post('/mix-picture',async(c,input)=>{
    const {mix,file,folder}=await getMix(c,input),film=c.job;
    if(!film?.current||film.status!=='done'||!film.pictureHash||film.pendingMaterials)throw Error('请选择已有当前整片画面的工程');
    const match=/^\/production-media\/renders\/([\w-]+)\/review\.mp4$/.exec(film.url);if(!match)throw Error('整片画面不可用');
    const picture=path.join(dir,'renders',match[1],'picture.mp4');if(await fileDigest(picture)!==film.pictureHash)throw Error('原画面已变化');
    const out=path.join(folder,'picture-'+randomUUID()+'.mp4');
    await exec(runtimeCommand('ffmpeg'),['-nostdin','-v','error','-i',picture,'-i',file,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-b:a','192k','-movflags','+faststart',out]);
    await fresh(c);const record={url:projectMediaUrl(dir,out),pictureHash:film.pictureHash,mixSha256:mix.sha256,sha256:await fileDigest(out),createdAt:new Date().toISOString()};
    await atomicJson(path.join(folder,'mix.json'),{...mix,picture:record});return record;
  });
  post('/delivery',async(_,input)=>registerDelivery(dir,input));
  post('/delivery-event',async(_,input)=>deliveryEvent(dir,input));
  return router;
}
