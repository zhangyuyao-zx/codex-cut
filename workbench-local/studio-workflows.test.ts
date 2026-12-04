import {expect,it} from 'vitest';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {describeStoryboardStills,registerStoryboardFrame,reviewStoryboardFrames} from '../tools/dots-production/studio.mjs';
import {createObjectProvider,saveObjectLayout} from './authored-objects';
import {initialShots,phraseReview,rankReferences} from './studio-direction';
import {compositionComparisons} from './film-direction';
import {deliveryEvent,registerDelivery} from './studio-deliveries';
import {runtimeCommand} from './runtime-paths';
import {createSceneModules} from './scene-modules';

it('retains independent objects, editable parameters and word cues when the project is reopened',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-objects-'));
  try{
    const objects=[{id:'title',label:'标题',kind:'text',value:'当前规定',wordId:'w',x:.1,y:.1,w:.8,h:.2},{id:'source',label:'证据',kind:'image',mediaId:'capture',x:.1,y:.3,w:.6,h:.5}];
    const id=await saveObjectLayout(dir,'测试',objects);
    expect(await saveObjectLayout(dir,'测试',objects)).toBe(id);
    const catalog=createSceneModules(process.cwd(),createObjectProvider(process.cwd(),dir));
    const r=await catalog.validate({moduleId:id,parameters:{value_title:'新规'}});
    expect(r.objects?.map(o=>o.id)).toEqual(['title','source']);
    expect(r.resolvedParameters).toMatchObject({value_title:'新规',cue_title:'w',value_source:'capture'});
    expect(r.objects?.every(o=>o.canvas?.transform)).toBe(true);
    await expect(saveObjectLayout(dir,'测试',[objects[0],objects[0]])).rejects.toThrow('独立标识');
  }finally{await rm(dir,{recursive:true,force:true});}
});
it('binds sentence, action and both cuts to actual current clips and distinguishes reference tasks',()=>{
  const ids=['a','b','c'],words=ids.map((id,i)=>({sourceId:id,text:['先看。','点亮金额。','结论。'][i],startMs:i*1000,endMs:i*1000+800}));
  const scenes=initialShots(words);scenes[1].beats=[{wordId:'b',label:'点亮金额'}];
  const resolved=scenes.map((s,i)=>({...s,startMs:i*1000,endMs:(i+1)*1000,beats:s.beats.map(b=>({...b,timeMs:1000}))}));
  const range=(id:string,i:number)=>({sceneId:id,from:i*30,end:(i+1)*30,latest:{from:i*30,url:id+'.mp4',status:'done',current:true},history:[]});
  const result=phraseReview({resolved:{scenes:resolved,words,durationMs:3000},plan:{scenes},cut:{},segmentReviews:ids.map(range)},'b')[0];
  expect(result.clips.map(c=>c.url)).toEqual(['b.mp4']);expect(result.anchors[0].text).toBe('点亮金额。');
  expect(result.transitions.map(t=>t.clips.map(c=>c.url))).toEqual([['a.mp4','b.mp4'],['b.mp4','c.mp4']]);
  const spanning=phraseReview({resolved:{scenes:resolved,words,durationMs:3000},plan:{scenes},cut:{input:{sentences:[{id:'span',wordIds:['a','b']},{id:'last',wordIds:['c']}] }},segmentReviews:ids.map(range)},'b')[0];
  expect(spanning.wordIds).toEqual(['a','b']);expect(spanning.clips.map(c=>c.url)).toEqual(['a.mp4','b.mp4']);
  const refs=[{id:'flow',label:'任务条件执行后反馈'},{id:'cases',label:'并列比较两个案例'}];
  expect(rankReferences('申请退回，等待条件成立后执行',refs)[0].id).toBe('flow');
  expect(rankReferences('比较两个方案的差距',refs)[0].id).toBe('cases');
  const design=(action:string)=>({relationship:'变化',objects:[{role:'main',layout:'居中'}],actions:[{action,before:'暗',after:'亮'}]});
  expect(compositionComparisons([{id:'a',design:design('点亮金额')},{id:'b',design:design('高亮金额')}] as any)).toHaveLength(1);
});
it('reviews sixteen exact stills atomically, keeps two revision notes and binds replacement evidence to its bytes',async()=>{
  const project=await mkdtemp(path.join(tmpdir(),'studio-board-')),dir=path.join(project,'production');
  try{
    await mkdir(path.join(dir,'assets'),{recursive:true});
    const image=path.join(dir,'assets','original.png');
    execFileSync(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','color=c=red:s=32x32','-frames:v','1',image]);
    const scenes=Array.from({length:16},(_,i)=>({id:'s'+i,title:'图 '+(i+1),intent:'核对',program:{moduleId:'editable-explainer',parameters:{}}}));
    const plan={scenes,requests:[{id:'mat',sceneId:'s2',status:'provided',fileName:'original.png'}]};
    await writeFile(path.join(dir,'production.json'),JSON.stringify({state:plan}));
    for(const scene of scenes)await registerStoryboardFrame({project,sceneId:scene.id,file:image,reason:'静态设计',source:'测试画面'});
    const rows=await describeStoryboardStills(project,plan);
    const decisions=rows.map((r,i)=>({sceneId:r.sceneId,sha256:r.frame.sha256,visualKey:r.frame.visualKey,decision:([2,6].includes(i)?'revise':'approve') as 'revise'|'approve',note:'意见 '+(i+1)}));
    await expect(reviewStoryboardFrames({project,basis:'批审',decisions:[decisions[0],{...decisions[1],sha256:'0'.repeat(64)}]})).rejects.toThrow('过期');
    expect((await describeStoryboardStills(project,plan)).every(r=>r.status==='pending')).toBe(true);
    await reviewStoryboardFrames({project,basis:'第3、7张重做，其余通过',decisions});
    expect((await describeStoryboardStills(project,plan)).filter(r=>r.approved)).toHaveLength(14);
    execFileSync(runtimeCommand('ffmpeg'),['-y','-v','error','-f','lavfi','-i','color=c=blue:s=32x32','-frames:v','1',image]);
    expect((await describeStoryboardStills(project,plan))[2].status).toBe('stale');
    await registerStoryboardFrame({project,sceneId:'s2',file:image,reason:'新取景',source:'复核'});
    const next=await describeStoryboardStills(project,plan);
    expect(next[2].history[0].revisionRequest.note).toBe('意见 3');expect(next[2].status).toBe('pending');
    expect(next[6].frame.revisionRequest.note).toBe('意见 7');
  }finally{await rm(project,{recursive:true,force:true});}
},25000);
it('keeps an exact delivery receipt separate from author review and other file versions',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-receipt-'));
  try{
    const file=path.join(dir,'copy.md');await writeFile(file,'第一版');
    const old=await registerDelivery(dir,{path:file,kind:'copy',version:'v1'});
    const event={id:old.id,sha256:old.sha256,status:'accepted',basis:'测试原话'};
    await Promise.all([deliveryEvent(dir,event),deliveryEvent(dir,event)]);
    await writeFile(file,'第二版');const next=await registerDelivery(dir,{path:file,kind:'copy',version:'v2'});
    await expect(deliveryEvent(dir,{...event,id:next.id})).rejects.toThrow('不一致');
    expect(JSON.parse(await readFile(path.join(dir,'deliveries',old.id,'record.json'),'utf8')).events.map((e:any)=>e.status)).toEqual(['accepted']);
    expect(next.events).toEqual([]);
  }finally{await rm(dir,{recursive:true,force:true});}
});
