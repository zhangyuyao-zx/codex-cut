import {afterEach,expect,it} from 'vitest';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {createEditionStore,editionDimensions,editionSettingsSchema,editionTiming,installEditionRoutes} from './studio-editions';
import {RenderLane} from './render-lane';
const dirs:string[]=[];
async function temporary(){const directory=await mkdtemp(path.join(tmpdir(),'edition-test-'));dirs.push(directory);return directory;}
afterEach(async()=>{await Promise.all(dirs.splice(0).map(dir=>rm(dir,{recursive:true,force:true})));});
const settings=()=>editionSettingsSchema.parse({format:'portrait',presentation:'faceless',scenes:[{sceneId:'scene',crop:{fit:'contain',x:.5,y:.5,scale:1}}]});
const fakeContext=()=>({key:'base-film-key',plan:{revision:2,scenes:[{id:'scene',title:'同一个场景'}],requests:[]},cut:{revision:3,asset:{url:'/cut-media/proxy.mp4'},preview:{url:'/cut-media/preview.mp4',revision:3},input:{timing:'verified'}},props:{duration:30,scenePrograms:[{id:'scene'}]},resolved:{stale:false,issues:[]},segmentReviews:[{sceneId:'scene',from:0,end:30}]});
it('validates exact formats and explicit scene voice alignment',()=>{
 expect(editionDimensions('portrait')).toEqual({width:1080,height:1920});expect(editionDimensions('landscape')).toEqual({width:1920,height:1080});expect(editionDimensions('square')).toEqual({width:1080,height:1080});
 const c=fakeContext(),voice={fileName:'audio-'+randomUUID()+'.wav',sha256:'a'.repeat(64),durationMs:1800};
 expect(()=>editionTiming(c,voice)).toThrow('每一镜');expect(editionTiming(c,{...voice,segments:[{sceneId:'scene',startMs:100,endMs:1600}]})).toEqual([{sceneId:'scene',sourceFrom:0,sourceDuration:30,from:0,duration:45,audioStartMs:100,audioEndMs:1600}]);
 expect(()=>editionTiming(c,{...voice,segments:[{sceneId:'different',startMs:0,endMs:1000}]})).toThrow('词序');
 expect(()=>editionSettingsSchema.parse({...settings(),scenes:[{sceneId:'scene',crop:{fit:'cover',x:2,y:0,scale:1}}]})).toThrow();
});
it('recovers interrupted derivative tasks while preserving files, settings and approval',async()=>{
 const dir=await temporary(),store=createEditionStore(dir),id=randomUUID(),renderId=randomUUID();
 await store.recover();expect((await store.read()).revision).toBe(0);
 await store.mutate(0,state=>state.editions.push({id,name:'竖版',configRevision:1,settings:settings(),renders:[{id:renderId,status:'rendering',sourceKey:'a'.repeat(64),configRevision:1,planRevision:2,cutRevision:3,createdAt:'now',durationFrames:30,width:1080,height:1920}]}));
 await store.recover();expect((await store.read()).editions[0].renders[0]).toMatchObject({status:'failed',id:renderId});
 const concurrent=await Promise.allSettled([store.mutate(2,s=>{s.editions[0].name='first';}),store.mutate(2,s=>{s.editions[0].name='second';})]);expect(concurrent.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((await store.read()).revision).toBe(3);
});
it('keeps edition renders and exact-file approvals separate, rejects stale state and tampered outputs',async()=>{
 const project=await temporary(),dir=path.join(project,'production');await mkdir(dir,{recursive:true});
 const primary={job:{id:'main-job'},lastGood:{id:'main-final'},approvals:['main-approved']};await writeFile(path.join(dir,'main-proof.json'),JSON.stringify(primary));
 let c=fakeContext(),dirty=false;const lane=new RenderLane(),app=express();app.use(express.json());const router=express.Router();
 await installEditionRoutes({router,root:process.cwd(),projectDir:project,context:async()=>structuredClone(c),lane,verifyPreview:async()=>{},assertEditable:async()=>{if(dirty)throw Error('未保存');},enforce:async()=>{},notify:()=>{},render:async(_context,task,persist)=>{
   await task.checkCurrent();const folder=path.join(dir,'renders',task.id);await mkdir(folder,{recursive:true});await writeFile(path.join(folder,'review.mp4'),'derivative bytes');await task.checkCurrent();task.status='done';task.url='/production-media/renders/'+task.id+'/review.mp4';task.sha256=createHash('sha256').update('derivative bytes').digest('hex');task.pictureHash='b'.repeat(64);await persist();
 }});app.use('/production',router);app.use((error:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(409).json({error:error.message}));
 const get=async()=>(await request(app).get('/production/studio/editions')).body;
 const post=(endpoint:string,data:any)=>request(app).post('/production/studio/'+endpoint).send(data);
 let snapshot=await get();const save={expectedRevision:snapshot.revision,expectedPlanRevision:2,expectedCutRevision:3,name:'竖版无人',...settings()};
 dirty=true;expect((await post('edition-save',save)).status).toBe(409);dirty=false;
 expect((await post('edition-save',{...save,expectedCutRevision:2})).status).toBe(409);expect((await post('edition-save',save)).status).toBe(200);
 snapshot=await get();const id=snapshot.editions[0].id;expect((await post('edition-save',{...save,id})).status).toBe(409);
 const rendered=await post('edition-render',{id,expectedRevision:snapshot.revision,expectedPlanRevision:2,expectedCutRevision:3});expect(rendered.status).toBe(200);
 for(let i=0;i<30;i++){snapshot=await get();if(snapshot.editions[0].renders[0]?.status==='done')break;await new Promise(resolve=>setTimeout(resolve,10));}
 const result=snapshot.editions[0].renders[0];expect(result.status).toBe('done');expect(snapshot.editions[0].approved).toBeUndefined();
 const approve={id,renderId:result.id,sha256:result.sha256,expectedRevision:snapshot.revision,basis:'这个竖版已看过，可以。'};
 expect((await post('edition-approve',{...approve,sha256:'a'.repeat(64)})).status).toBe(409);expect((await post('edition-approve',approve)).status).toBe(200);expect((await get()).editions[0].approvedCurrent).toBe(true);
 expect(JSON.parse(await readFile(path.join(dir,'main-proof.json'),'utf8'))).toEqual(primary);
 await writeFile(path.join(dir,'renders',result.id,'review.mp4'),'tampered');snapshot=await get();expect(snapshot.editions[0].approvedCurrent).toBe(false);
 expect((await post('edition-approve',{...approve,expectedRevision:snapshot.revision})).status).toBe(409);
 c.plan.revision=3;expect((await post('edition-render',{id,expectedRevision:snapshot.revision,expectedPlanRevision:2,expectedCutRevision:3})).status).toBe(409);
 expect((await get()).editions[0].approvedCurrent).toBe(false);
});
it('does not adopt a derivative if configuration changes during rendering',async()=>{
 const project=await temporary(),dir=path.join(project,'production'),lane=new RenderLane(),c=fakeContext();const app=express();app.use(express.json());const router=express.Router();let release!:()=>void;const hold=new Promise<void>(r=>release=r);
 await installEditionRoutes({router,root:process.cwd(),projectDir:project,context:async()=>c,lane,verifyPreview:async()=>{},assertEditable:async()=>{},enforce:async()=>{},notify:()=>{},render:async(_c,task)=>{await hold;await task.checkCurrent();throw Error('must reject first');}});app.use('/p',router);app.use((error:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(409).json({error:error.message}));
 const get=async()=>(await request(app).get('/p/studio/editions')).body,post=(type:string,data:any)=>request(app).post('/p/studio/'+type).send(data);
 let state=await get();await post('edition-save',{expectedRevision:state.revision,expectedPlanRevision:2,expectedCutRevision:3,name:'First',...settings()});state=await get();const id=state.editions[0].id;await post('edition-render',{id,expectedRevision:state.revision,expectedPlanRevision:2,expectedCutRevision:3});
 state=await get();const busy=await post('edition-render',{id,expectedRevision:state.revision,expectedPlanRevision:2,expectedCutRevision:3});expect(busy.status).toBe(409);
 await post('edition-save',{id,expectedRevision:state.revision,expectedPlanRevision:2,expectedCutRevision:3,name:'Second',...settings(),format:'square'});release();
 for(let i=0;i<30;i++){state=await get();if(state.editions[0].renders[0].status==='failed')break;await new Promise(r=>setTimeout(r,10));}
 expect(state.editions[0].name).toBe('Second');expect(state.editions[0].renders[0]).toMatchObject({status:'failed'});expect(state.editions[0].renders[0].error).toContain('已更新');expect(lane.isBusy()).toBe(false);
});
