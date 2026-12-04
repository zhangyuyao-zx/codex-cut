import {expect,it} from 'vitest';
import {mkdtemp,readFile,rm,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {renderMix,type Mix} from './studio-mixer';
import {runtimeCommand} from './runtime-paths';
import {fileDigest} from './segment-reviews';
const exec=promisify(execFile);
const fileFor=(dir:string,url:string)=>path.join(dir,url.replace('/production-media/',''));
async function pcm(file:string){const {stdout}=await exec(runtimeCommand('ffmpeg'),['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','pipe:1'],{encoding:'buffer'});return stdout;}
function rms(bytes:Buffer,start=0,end=bytes.length/4){let sum=0;for(let i=start;i<end;i++)sum+=bytes.readFloatLE(i*4)**2;return Math.sqrt(sum/(end-start));}
it('exports actual processed solo tracks and changes only music when its gain drops by 3 dB',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'studio-mixer-'));
 try{
  const tracks=[];for(const[role,frequency,duration]of[['voice',440,1.2],['music',660,.4],['sfx',880,.2]] as const){const file=path.join(dir,role+'.wav');await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i',`sine=frequency=${frequency}:duration=${duration}`,file]);tracks.push({role,path:file,gainDb:role==='voice'?-2:role==='sfx'?-4:0,offsetMs:role==='music'?200:role==='sfx'?700:0});}
  const first=await renderMix(dir,{name:'Original',tracks},5,30);
  expect(first.stems.every(stem=>stem.solo?.durationFrames===30)).toBe(true);for(const stem of first.stems){expect(stem.original!.sha256).toBe(await fileDigest(stem.original!.uri));expect(stem.sha256).toBe(await fileDigest(fileFor(dir,stem.url)));}
  const second=await renderMix(dir,{name:'Music -3 dB',baseMixId:first.id,tracks:first.stems.map(stem=>({role:stem.role,stemId:stem.id,gainDb:stem.role==='music'?-3:stem.gainDb,offsetMs:stem.offsetMs,muted:stem.muted}))},5,30);
  for(const role of ['voice','sfx'] as const){const a=first.stems.find(s=>s.role===role)!,b=second.stems.find(s=>s.role===role)!;expect(b.sha256).toBe(a.sha256);expect(b.url).toBe(a.url);expect(b.solo!.sha256).toBe(a.solo!.sha256);expect(await pcm(fileFor(dir,b.solo!.url))).toEqual(await pcm(fileFor(dir,a.solo!.url)));}
  const a=first.stems.find(s=>s.role==='music')!,b=second.stems.find(s=>s.role==='music')!,before=await pcm(fileFor(dir,a.solo!.url)),after=await pcm(fileFor(dir,b.solo!.url));expect(rms(after)/rms(before)).toBeCloseTo(10**(-3/20),6);
  expect(rms(before,0,9600)).toBe(0);expect(rms(before,28800,48000)).toBe(0);expect(before.length/4).toBe(48000);
  expect(second.comparison).toEqual({baseMixId:first.id,baseSha256:first.sha256,changedRoles:['music'],ranges:[{startMs:200,endMs:600,roles:['music']}]});
  expect(second.sha256).not.toBe(first.sha256);expect(JSON.parse(await readFile(path.join(dir,'mixes',first.id,'mix.json'),'utf8'))).toEqual(first);
 }finally{await rm(dir,{recursive:true,force:true});}
},20000);
it('applies mute, delay and tail trim to solos, compares legacy stems without rewriting their records, and preserves prior data on failure',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'studio-mixer-legacy-'));
 try{
  const voice=path.join(dir,'voice.wav'),music=path.join(dir,'music.wav');for(const file of[voice,music])await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=duration=1.2',file]);
  const first=await renderMix(dir,{name:'Legacy fixture',tracks:[{role:'voice',path:voice},{role:'music',path:music,offsetMs:700}]},1,30);
  const legacy:Mix={...first,stems:first.stems.map(({solo,durationMs,original,...stem})=>stem)};const oldFile=path.join(dir,'mixes',first.id,'mix.json');await writeFile(oldFile,JSON.stringify(legacy));const oldBytes=await readFile(oldFile);
  const second=await renderMix(dir,{name:'Mute music',baseMixId:first.id,tracks:first.stems.map(stem=>({role:stem.role,stemId:stem.id,gainDb:stem.gainDb,offsetMs:stem.offsetMs,muted:stem.role==='music'}))},1,30);
  const processed=await pcm(fileFor(dir,second.stems.find(s=>s.role==='music')!.solo!.url));expect(rms(processed)).toBe(0);expect(processed.length/4).toBe(48000);expect(second.comparison!.ranges).toEqual([{startMs:700,endMs:1000,roles:['music']}]);expect(await readFile(oldFile)).toEqual(oldBytes);
  const files=(await readdir(path.join(dir,'mixes'))).sort();await expect(renderMix(dir,{name:'Invalid',baseMixId:first.id,tracks:[{role:'voice',path:path.join(dir,'missing.wav')}]},1,30)).rejects.toBeDefined();expect((await readdir(path.join(dir,'mixes'))).sort()).toEqual(files);expect(await readFile(oldFile)).toEqual(oldBytes);
  await expect(renderMix(dir,{name:'Wrong cut',baseMixId:first.id,tracks:[{role:'voice',path:voice}]},2,30)).rejects.toThrow('当前粗剪不同');
 }finally{await rm(dir,{recursive:true,force:true});}
},20000);
