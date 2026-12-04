import type {Scene} from './production-store';
type Word={sourceId:string;legacySourceId?:string;text:string;startMs:number;endMs:number};
export function editableProgram(title:string,subject:string,mode='focus'){
  return {moduleId:'editable-explainer',parameters:{headline:title,subject,mode}};
}
export function sentencesForScene(words:Word[],sentences:{id:string;wordIds:string[]}[]=[]) {
  const ids=new Map(sentences.flatMap(s=>s.wordIds.map(id=>[id,s.id] as const)));
  const result:{id:string;text:string;startMs:number;endMs:number;wordIds:string[]}[]=[];
  let current:typeof result[number]|undefined,previousGroup:string|undefined;
  for(const word of words){
    const group=ids.get(word.sourceId)??ids.get(word.legacySourceId??'');
    if(!current||group!==previousGroup||word.startMs-current.endMs>650||(!group&&/[。！？.!?]$/.test(current.text))){
      current={id:group??word.sourceId,text:'',startMs:word.startMs,endMs:word.endMs,wordIds:[]};result.push(current);
    }
    const space=/[a-z0-9]$/i.test(current.text)&&/^[a-z0-9]/i.test(word.text)?' ':'';
    current.text+=space+word.text;current.endMs=word.endMs;current.wordIds.push(word.sourceId);previousGroup=group;
  }
  return result;
}
export function initialShots(words:Word[],sentences?:{id:string;wordIds:string[]}[]):Scene[]{
  const byId=new Map(words.map(w=>[w.sourceId,w]));
  return sentencesForScene(words,sentences).map(s=>{
    const match=s.text.search(/[，,；;：:]/u);
    const subject=(match>0?s.text.slice(0,match):s.text).replace(/[。！？.!?]$/u,'');
    const detail=match>0?s.text.slice(match+1).replace(/[。！？.!?]$/u,''):'';
    const mode=/并列|对比|比较|分别|差距/.test(s.text)?'compare':detail?'process':'focus';
    let end=0;
    const cue=s.wordIds.find(id=>{const w=byId.get(id);if(!w)return false;const start=end;end+=w.text.length;return start>=match+1;});
    return {id:s.id,title:s.text.slice(0,110),intent:s.text,startWordId:s.wordIds[0],endWordId:s.wordIds.at(-1)!,
      beats:cue&&detail?[{wordId:cue,label:mode==='compare'?'出现对照项':'显示后续状态'}]:[],
      program:{moduleId:'editable-explainer',parameters:{headline:subject.slice(0,35),subject,detail,mode}}};
  });
}
export type ClipPart={url:string;start:number;end:number;sceneId:string};
export function phraseReview(c:any,sceneId:string){
  const active=c.resolved.scenes.find((s:any)=>s.id===sceneId);if(!active)return [];
  const reviews=new Map<string,any>(c.segmentReviews.map((r:any)=>[r.sceneId,r]));
  const duration=Math.round(c.resolved.durationMs*.03);
  const playback=(from:number,end:number)=>{
    const clips:ClipPart[]=[],missing:string[]=[];
    for(const shot of c.plan.scenes){
      const r=reviews.get(shot.id);if(!r||r.end<=from||r.from>=end)continue;
      const candidate=[r.latest,r.approved,...r.history].find(v=>v?.current&&v.status==='done'&&v.url);
      if(!candidate){missing.push(shot.title);continue;}
      clips.push({url:candidate.url,start:(Math.max(r.from,from)-candidate.from)/30,end:(Math.min(r.end,end)-candidate.from)/30,sceneId:shot.id});
    }
    if((missing.length||!clips.length)&&c.job?.current&&c.job.status==='done'&&c.job.url){
      return {clips:[{url:c.job.url,start:from/30,end:end/30,sceneId}],missing:[]};
    }
    return {clips,missing};
  };
  const range=reviews.get(sceneId);
  const words:Word[]=c.resolved.words;
  const sentences=sentencesForScene(words,c.cut.input?.sentences).filter(s=>s.endMs>active.startMs&&s.startMs<active.endMs);
  const byId=new Map(words.map(w=>[w.sourceId,w]));
  return sentences.map((sentence,index,all)=>{
    const anchors=sentence.wordIds.map(id=>byId.get(id)!).flatMap(w=>{
      const owner=c.resolved.scenes.find((shot:any)=>w.startMs>=shot.startMs&&w.startMs<shot.endMs)??active;
      const ids=[w.sourceId,w.legacySourceId].filter(Boolean);
      const actions=(owner.design?.actions??[]).filter((a:any)=>ids.includes(a.wordId));
      const beats=(owner.beats??[]).filter((b:any)=>ids.includes(b.wordId)||b.timeMs===w.startMs);
      if(!actions.length&&!beats.length)return [];
      return [{id:w.sourceId,text:w.text,timeMs:w.startMs,actions,beats,
        ...playback(Math.max(0,Math.floor(w.startMs*.03)-6),Math.min(duration,Math.ceil(w.endMs*.03)+18))}];
    });
    const from=Math.max(0,Math.floor(sentence.startMs*.03)),end=Math.min(duration,Math.max(from+1,Math.ceil(sentence.endMs*.03)));
    const transitions:{label:string;clips:ClipPart[];missing:string[]}[]=[];
    if(range&&index===0&&range.from>0)transitions.push({label:'上一镜怎样接进来',...playback(Math.max(0,range.from-24),Math.min(duration,range.from+24))});
    if(range&&index===all.length-1&&range.end<duration)transitions.push({label:'怎样交给下一镜',...playback(Math.max(0,range.end-24),Math.min(duration,range.end+24))});
    return {...sentence,actions:anchors.flatMap(a=>a.actions),beats:anchors.flatMap(a=>a.beats),anchors,transitions,...playback(from,end),
      estimated:!!c.cut.input&&c.cut.input.timing!=='verified'};
  });
}
const themes=[
  {mode:'process',keys:/退回|修改|工单|条件|复核|提交|审批|执行|反馈|修改|修订|迭代|process|revise|approve/gi,terms:'任务 任务板 条件 执行 反馈 修改 流程 变化'},
  {mode:'compare',keys:/并列|对比|比较|两种|两套|同时|分别|差距|compare|contrast/gi,terms:'并列 并行 案例 对比 比较 两组'},
  {mode:'evidence',keys:/原文|原始|资料|证据|字段|出处|规定|引用|evidence|source/gi,terms:'原文 资料 文件 页面 定位 字段 证据'},
  {mode:'focus',keys:/转交|流向|交给|传递|转移|接手|所有者|传给|transfer/gi,terms:'转交 对象 传递 移交 接手'}];
export function rankReferences(query:string,rows:any[]){
  const normalized=query.toLowerCase(),words=[...new Intl.Segmenter('zh',{granularity:'word'}).segment(normalized)].filter(t=>t.isWordLike&&t.segment.length>1).map(t=>t.segment);
  const relevant=themes.map(t=>({...t,count:(query.match(t.keys)??[]).length})).filter(t=>t.count).sort((a,b)=>b.count-a.count);
  return rows.map(row=>{
    const use=[row.label,row.learn,row.adaptation?.useWhen,...(row.tags??[])].filter(Boolean).join(' ').toLowerCase();
    const matched=words.filter(w=>use.includes(w));
    const score=matched.length*3+relevant.reduce((n,t)=>n+t.terms.split(' ').filter(w=>use.includes(w)).length*Math.min(t.count,2),0);
    return {...row,score,mode:row.mode??relevant[0]?.mode??'focus',reason:row.adaptation?.useWhen||row.learn||row.label};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,2);
}
