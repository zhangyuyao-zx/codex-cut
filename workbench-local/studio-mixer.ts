import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readdir,readFile,rm,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {fileDigest} from './segment-reviews';
import {runtimeCommand} from './runtime-paths';
import {atomicJson,identity,projectMediaUrl,regular} from './studio-files';
import {probeSoundtrack} from './production-soundtrack';
const exec=promisify(execFile);
export const roles=['voice','music','sfx'] as const;
type Role=typeof roles[number];
export const stemSchema=z.object({role:z.enum(roles),path:z.string().optional(),stemId:z.uuid().optional(),gainDb:z.number().min(-75).max(18).default(0),offsetMs:z.number().int().min(0).max(86400000).default(0),muted:z.boolean().default(false)});
export type Stem={id:string;role:Role;gainDb:number;offsetMs:number;muted:boolean;sha256:string;url:string;name:string;durationMs?:number;original?:{uri:string;sha256:string};solo?:{url:string;sha256:string;durationFrames:number}};
export type MixComparison={baseMixId:string;baseSha256:string;changedRoles:Role[];ranges:{startMs:number;endMs:number;roles:Role[]}[]};
export type Mix={id:string;name:string;createdAt:string;cutRevision:number;durationFrames:number;sha256:string;url:string;stems:Stem[];comparison?:MixComparison};
async function audioDuration(file:string){const {stdout}=await exec(runtimeCommand('ffprobe'),['-v','error','-show_entries','format=duration','-of','json',file]);const seconds=Number(JSON.parse(stdout).format?.duration);if(!Number.isFinite(seconds)||seconds<=0)throw Error('声音分轨时长无效');return seconds*1000;}
async function savedMixes(dir:string):Promise<Mix[]>{let entries;try{entries=await readdir(path.join(dir,'mixes'),{withFileTypes:true});}catch(error:any){if(error.code==='ENOENT')return [];throw error;}return(await Promise.all(entries.filter(e=>e.isDirectory()&&z.uuid().safeParse(e.name).success).map(async entry=>{try{return JSON.parse(await readFile(path.join(dir,'mixes',entry.name,'mix.json'),'utf8')) as Mix;}catch(error:any){if(error.code==='ENOENT')return null;throw error;}}))).filter((mix):mix is Mix=>mix!==null);}
/** Report only intervals where a changed, audible track contributes to either version. */
export function mixComparison(base:Mix,current:Mix):MixComparison{
  const changedRoles:Role[]=[],intervals:MixComparison['ranges']=[];
  const durationMs=current.durationFrames*1000/30;
  for(const role of roles){const before=base.stems.find(s=>s.role===role),after=current.stems.find(s=>s.role===role);
    const same=before&&after&&(before.solo&&after.solo?before.solo.sha256===after.solo.sha256:before.sha256===after.sha256&&before.gainDb===after.gainDb&&before.offsetMs===after.offsetMs&&before.muted===after.muted);
    if(same||!before&&!after)continue;changedRoles.push(role);
    for(const stem of [before,after]){if(!stem||stem.muted)continue;const startMs=Math.min(durationMs,stem.offsetMs),endMs=Math.min(durationMs,stem.offsetMs+(stem.durationMs??durationMs));if(endMs>startMs)intervals.push({startMs,endMs,roles:[role]});}
  }
  intervals.sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs);const ranges:MixComparison['ranges']=[];
  for(const interval of intervals){const previous=ranges.at(-1);if(previous&&interval.startMs<=previous.endMs){previous.endMs=Math.max(previous.endMs,interval.endMs);previous.roles=[...new Set([...previous.roles,...interval.roles])];}else ranges.push({...interval});}
  return{baseMixId:base.id,baseSha256:base.sha256,changedRoles,ranges};
}
export async function renderMix(dir:string,raw:unknown,cutRevision:number,durationFrames:number,voiceFile?:string){
  const input=z.object({name:identity,tracks:z.array(stemSchema).min(1).max(3),baseMixId:z.uuid().optional()}).parse(raw);
  if(!Number.isSafeInteger(durationFrames)||durationFrames<1||input.tracks.every(t=>t.muted)||new Set(input.tracks.map(t=>t.role)).size!==input.tracks.length)throw Error('请选择有效且互不重复的声音轨');
  if(!input.tracks.some(t=>t.role==='voice'))throw Error('请选择本版人声轨');
  const previous=await savedMixes(dir),base=input.baseMixId?previous.find(m=>m.id===input.baseMixId):undefined;
  if(input.baseMixId&&!base)throw Error('比较基准混音不存在，请刷新后重试');
  if(base&&(base.cutRevision!==cutRevision||base.durationFrames!==durationFrames))throw Error('比较基准与当前粗剪不同，请选择同一时长和版本的混音');
  if(base){const master=path.join(dir,'mixes',base.id,'master.wav');if(await fileDigest(master)!==base.sha256)throw Error('比较基准母带已变化，请重新核对');for(const stem of base.stems){if(await fileDigest(path.join(dir,'audio-stems',stem.id+'.wav'))!==stem.sha256)throw Error('比较基准的原始分轨已变化，请重新核对');if(stem.solo){const fileName='solo-'+stem.role+'.wav';if(await fileDigest(path.join(dir,'mixes',base.id,fileName))!==stem.solo.sha256)throw Error('比较基准的处理后单轨已变化，请重新核对');}}}
  const id=randomUUID(),folder=path.join(dir,'mixes',id),stemDir=path.join(dir,'audio-stems');
  await mkdir(folder,{recursive:true});await mkdir(stemDir,{recursive:true});
  const stems:Stem[]=[],args:string[]=[],generatedFiles:string[]=[];
  try{
  for(const track of input.tracks){
    const stemId=track.stemId??randomUUID(),file=path.join(stemDir,stemId+'.wav');
    if(track.stemId&&track.path)throw Error('每轨选择一个已有分轨或新文件');
    const prior=track.stemId?previous.flatMap(m=>m.stems).find(s=>s.id===stemId):undefined;
    const source=track.path??(!track.stemId&&track.role==='voice'?voiceFile:undefined);let original=prior?.original;
    if(!track.stemId){
      if(!source||!path.isAbsolute(source))throw Error('缺少分轨文件');
      await regular(source);original={uri:source,sha256:await fileDigest(source)};generatedFiles.push(file);
      await exec(runtimeCommand('ffmpeg'),['-nostdin','-v','error','-i',source,'-map','0:a:0','-vn','-ar','48000','-ac','2','-c:a','pcm_f32le',file]);
      if(await fileDigest(source)!==original.sha256)throw Error('原始声音在导入期间已变化，请重试');
    }
    await regular(file);const sha256=await fileDigest(file);if(prior&&prior.sha256!==sha256)throw Error('原始分轨已变化，不能沿用旧试听版本的身份');
    args.push('-i',file);
    stems.push({id:stemId,name:source?path.basename(source):prior?.name??track.role,role:track.role,gainDb:track.gainDb,offsetMs:track.offsetMs,muted:track.muted,sha256,url:projectMediaUrl(dir,file),durationMs:await audioDuration(file),...(original?{original}:{})});
  }
  const filters=stems.map((t,i)=>'['+i+':a]volume='+(t.muted?'0':t.gainDb+'dB')+',adelay='+t.offsetMs+':all=1,apad,atrim=end_sample='+durationFrames*1600+',asplit=2[m'+i+'][solo'+i+']');
  filters.push(stems.map((_,i)=>'[m'+i+']').join('')+'amix=inputs='+stems.length+':normalize=0[master]');
  const master=path.join(folder,'master.wav'),outputs=stems.flatMap((stem,i)=>['-map','[solo'+i+']','-c:a','pcm_f32le',path.join(folder,'solo-'+stem.role+'.wav')]);
  await exec(runtimeCommand('ffmpeg'),['-nostdin','-v','error',...args,'-filter_complex',filters.join(';'),'-map','[master]','-c:a','pcm_s24le',master,...outputs]);
  await probeSoundtrack(master,durationFrames);
  for(const stem of stems){const source=path.join(stemDir,stem.id+'.wav');if(await fileDigest(source)!==stem.sha256)throw Error('原始分轨在混音期间已变化，请重试');const file=path.join(folder,'solo-'+stem.role+'.wav');await probeSoundtrack(file,durationFrames);stem.solo={url:projectMediaUrl(dir,file),sha256:await fileDigest(file),durationFrames};}
  const mix:Mix={id,name:input.name,cutRevision,durationFrames,stems,createdAt:new Date().toISOString(),sha256:await fileDigest(master),url:projectMediaUrl(dir,master)};
  if(base){
    // Old records are read as-is. Use source duration only for this comparison, without migrating their files.
    const comparable={...base,stems:await Promise.all(base.stems.map(async stem=>({...stem,durationMs:stem.durationMs??await audioDuration(path.join(stemDir,stem.id+'.wav'))})))};
    mix.comparison=mixComparison(comparable,mix);
    if(await fileDigest(path.join(dir,'mixes',base.id,'master.wav'))!==base.sha256)throw Error('比较基准在生成期间已变化，请重试');
  }
  await atomicJson(path.join(folder,'mix.json'),mix);return mix;
  }catch(error){await rm(folder,{recursive:true,force:true});await Promise.all(generatedFiles.map(file=>unlink(file).catch(()=>undefined)));throw error;}
}
