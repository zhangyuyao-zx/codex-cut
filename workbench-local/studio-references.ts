import path from 'node:path';
import {readOptional} from './studio-files';
import {createContentDigester} from './cut-media-identity';
import {rankReferences} from './studio-direction';
const digest=createContentDigester();
export async function referenceCatalog(root:string,project:string,c:any){
  const dir=path.join(project,'production'), book=await readOptional<any>(path.join(dir,'authoring.json'));
  const config=await readOptional<{file:string}>(path.join(root,'projects','reference-registry.json'));
  const registry=process.env.WORKBENCH_REFERENCE_REGISTRY||config?.file;
  const data=registry?await readOptional<any>(registry):null;
  const rows=new Map<string,any>();
  const add=(item:any)=>{if(item.id&&item.file&&item.sha256&&item.to>item.from&&item.acceptanceScope&&item.kind!=='failure')rows.set(item.id,item);};
  for(const r of data?.entries??[])if(r.media)add({...r,file:path.resolve(path.dirname(registry!),r.media.file),sha256:r.media.sha256,from:r.media.fromSeconds,to:r.media.toSeconds,sourceCode:r.sourceCode?path.resolve(path.dirname(registry!),r.sourceCode):undefined});
  for(const [id,raw] of Object.entries(book?.references??{})){const r=raw as any;add({...r,id,file:path.resolve(dir,r.file)});}
  const journal=await readOptional<any>(path.join(dir,'director','journal.json'));
  for(const r of journal?.lessons??[]){
    if(!r.adopted||r.category==='否决案例'||!r.source)continue;
    const relative=/^\/production-media\/(imports\/[\w-]+\.(?:mp4|mov|webm)|renders\/[\w-]+\/review\.mp4)$/.exec(r.source.url)?.[1];
    if(!relative)continue;
    add({id:'learned-'+r.id,file:path.join(dir,relative),sha256:r.source.sha256,from:0,to:r.source.durationMs/1000,
      label:r.title,learn:r.motion,acceptanceScope:'本片采用的创作经验，仅作参考',avoid:r.avoid,
      adaptation:{useWhen:r.when,avoid:r.avoid,eventSequence:[r.composition,r.motion,r.transition],replace:[r.implementation]}});
  }
  for(const r of c.segmentReviews){
    const a=r.approved,shot=c.plan.scenes.find((s:any)=>s.id===r.sceneId);
    if(!a?.current||!a.url||a.status!=='done'||!shot?.program)continue;
    const m=/^\/production-media\/renders\/([\w-]+)\/review\.mp4$/.exec(a.url);if(!m)continue;
    rows.set('shot-'+r.sceneId,{id:'shot-'+r.sceneId,sceneId:r.sceneId,label:shot.title,learn:shot.intent,adaptation:{useWhen:shot.design?.relationship},acceptanceScope:'当前工程已确认的具体样片',from:0,to:(a.end-a.from)/30,videoUrl:a.url,program:shot.program});
  }
  return [...rows.values()];
}
export function suggestReferences(query:string,rows:any[],sceneId?:string){
  return rankReferences(query,rows.filter(r=>!sceneId||r.sceneId!==sceneId)).map(r=>({id:r.id,label:r.label,reason:r.reason,avoid:r.avoid||'',scope:r.acceptanceScope,mode:r.mode,from:r.from,to:r.to,sourceCode:r.sourceCode,sourceExport:r.sourceExport,adaptation:r.adaptation,url:r.videoUrl??'/api/production/studio/reference-media/'+encodeURIComponent(r.id)}));
}
export async function referenceFile(rows:any[],id:string){
  const r=rows.find(r=>r.id===id);
  if(!r?.file||await digest(r.file)!==r.sha256)throw Error('参考片段未登记或文件已变化');
  return r.file;
}
