import {afterEach,expect,it} from 'vitest';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {createRoughcutService,projectCutWords} from './roughcut-service';
import {draftScript,alignNativeTranscript} from './native-input';
import {runtimeCommand} from './runtime-paths';
const exec=promisify(execFile),dirs:string[]=[];
async function temporary(){const dir=await mkdtemp(path.join(tmpdir(),'native-input-'));dirs.push(dir);return dir;}
afterEach(async()=>{await Promise.all(dirs.splice(0).map(d=>rm(d,{recursive:true,force:true})));});
it('makes stable sentence and selectable word identities and keeps unmatched scene references',()=>{
  const draft=draftScript('第一句。第二句！第三句？');expect(draft.input.sentences).toHaveLength(3);expect(draft.words.length).toBeGreaterThan(3);
  const actual=draft.words.map((w,i)=>({...w,id:'actual-'+i,startMs:w.startMs+5,endMs:w.endMs+5}));
  const aligned=alignNativeTranscript(draft.input,draft.words,actual);expect(aligned.input.timing).toBe('verified');expect(aligned.words.map(w=>w.id)).toEqual(draft.words.map(w=>w.id));
  const missing=alignNativeTranscript(draft.input,draft.words,actual.slice(1));expect(missing.input.timing).toBe('needs-alignment');expect(missing.input.realignmentRequired!.wordIds).toContain(draft.words[0].id);expect(missing.words).toHaveLength(draft.words.length);
  const inferred=alignNativeTranscript(draft.input,draft.words,[{id:'sentence-time',text:draft.words.map(w=>w.text).join(''),startMs:0,endMs:draft.durationMs}]);expect(inferred.input.timing).toBe('needs-alignment');expect(inferred.input.realignmentRequired!.reason).toContain('内插');
  expect(draftScript('First sentence. Second sentence. Third sentence.').input.sentences).toHaveLength(3);
  expect(()=>draftScript('   ')).toThrow();
});
it('imports real WAV directly with the genuine audible track and frame-bounded duration',async()=>{
  const dir=await temporary(),wav=path.join(dir,'real.wav');
  await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=frequency=440:duration=1.05',wav]);
  const service=await createRoughcutService(path.join(dir,'cut'));const state=await service.importFile(wav);
  expect(state.input).toMatchObject({mode:'narration',timing:'verified'});expect(Math.abs(state.asset!.durationMs-1050)).toBeLessThanOrEqual(1000/30);
  const proxy=path.join(dir,'cut',path.basename(state.asset!.url));
  const audio=await exec(runtimeCommand('ffmpeg'),['-v','error','-i',proxy,'-vn','-f','f32le','-ac','1','-ar','8000','pipe:1'],{encoding:'buffer'});
  let peak=0;for(let i=0;i+4<=audio.stdout.length;i+=4)peak=Math.max(peak,Math.abs(audio.stdout.readFloatLE(i)));expect(peak).toBeGreaterThan(.05);
  expect((await createRoughcutService(path.join(dir,'cut'))).get()).resolves.toEqual(state);
},20000);
it('opens three-sentence script, renders, replaces formal voice repeatedly, calibrates and undoes with identities intact',async()=>{
  const dir=await temporary(),service=await createRoughcutService(path.join(dir,'cut'));
  const draft=await service.createScript(0,'我们准备开工。声音稍后录制。画面现在设计。');
  expect(draft.input?.timing).toBe('estimated');expect(draft.input?.sentences).toHaveLength(3);expect(projectCutWords(draft).map(w=>w.sourceId)).toEqual(draft.words.map(w=>w.id));
  await service.render();expect((await service.get()).preview?.revision).toBe(1);
  const corrected=await service.setTranscript(1,draft.words.map((w,i)=>i? w:{...w,text:'我们先'}));expect(corrected.words[0].text).toBe('我们先');expect(corrected.input?.timing).toBe('estimated');
  const wav=path.join(dir,'formal.wav');await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=frequency=330:duration=2',wav]);
  const first=await service.replaceNarration(2,wav);expect(first.input).toMatchObject({mode:'narration',timing:'needs-alignment',lineageId:draft.input!.lineageId,linkedSourceUrls:[draft.asset!.url]});
  expect(first.words.map(w=>w.id)).toEqual(corrected.words.map(w=>w.id));expect(first.input!.realignmentRequired!.wordIds).toHaveLength(first.words.length);
  const second=await service.replaceNarration(3,wav);expect(second.input!.linkedSourceUrls).toEqual([draft.asset!.url,first.asset!.url]);
  await expect(service.replaceNarration(3,wav)).rejects.toMatchObject({code:'STALE_REVISION'});expect((await service.get()).revision).toBe(4);
  const actual=second.words.map((w,i)=>({...w,id:'whisper-'+i}));const verified=await service.setTranscript(4,actual);expect(verified.input?.timing).toBe('verified');expect(verified.words.map(w=>w.id)).toEqual(draft.words.map(w=>w.id));
  const reopened=await createRoughcutService(path.join(dir,'cut'));expect(await reopened.get()).toEqual(verified);
  await reopened.undo(5);await reopened.undo(6);const restored=await reopened.undo(7);expect(restored.asset).toEqual(draft.asset);expect(restored.input?.timing).toBe('estimated');expect(restored.words).toEqual(corrected.words);
},30000);
it('keeps previous source and preview through failed replacement and retries safely',async()=>{
  const dir=await temporary(),wav=path.join(dir,'source.wav');await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=duration=0.5',wav]);
  const cut=path.join(dir,'cut'),service=await createRoughcutService(cut);await service.importFile(wav);await service.render();const before=await service.get(),files=(await readdir(cut)).sort();
  const bad=path.join(dir,'bad.wav');await writeFile(bad,'not audio');await expect(service.replaceNarration(1,bad)).rejects.toBeDefined();
  const failed=await service.get();expect(failed.asset).toEqual(before.asset);expect(failed.preview).toEqual(before.preview);expect(failed.revision).toBe(before.revision);expect(failed.busy).toBe(false);expect((await readdir(cut)).filter(f=>!files.includes(f))).toEqual(['history']);
  const retried=await service.replaceNarration(1,wav);expect(retried.revision).toBe(2);expect(retried.input?.timing).toBe('needs-alignment');
  const file=JSON.parse(await readFile(path.join(cut,'roughcut.json'),'utf8'));expect(file.files.sourceFileName).toMatch(/\.wav$/);
},20000);
it('keeps the previous video entry functional',async()=>{
  const dir=await temporary(),video=path.join(dir,'real.mp4');await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=30:d=0.5','-f','lavfi','-i','sine=duration=0.5','-shortest','-c:v','libx264','-pix_fmt','yuv420p',video]);
  const service=await createRoughcutService(path.join(dir,'cut'));const state=await service.importFile(video);expect(state.input?.mode).toBe('video');await service.render();await service.verifyPreview(1);
},20000);
