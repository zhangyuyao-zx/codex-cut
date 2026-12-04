import {expect,it} from 'vitest';
import express from 'express';
import request from 'supertest';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {roughcutRoutes} from './roughcut-routes';
import {runtimeCommand} from './runtime-paths';
it('HTTP starts a script, uploads formal WAV, preserves IDs and rejects stale or empty requests',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'native-input-http-'));
 try{
  const app=express();app.use(express.json());app.use('/cut',await roughcutRoutes(path.join(dir,'cut')));app.use((error:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(409).json({error:error.message,code:error.code}));
  const get=()=>request(app).get('/cut');expect((await get()).body.capabilities.nativeInputs).toBe(true);
  expect((await request(app).post('/cut/script').send({expectedRevision:0,text:' '})).status).toBe(409);expect((await get()).body.revision).toBe(0);
  const draft=await request(app).post('/cut/script').send({expectedRevision:0,text:'第一句。第二句。第三句。'});expect(draft.status).toBe(200);expect(draft.body.input.sentences).toHaveLength(3);
  const wav=path.join(dir,'voice.wav');await promisify(execFile)(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=duration=0.5',wav]);const bytes=await readFile(wav);
  const replace=(revision:number)=>request(app).post('/cut/upload').query({name:'voice.wav',mode:'replace-narration',expectedRevision:revision}).set('Content-Type','application/octet-stream').send(bytes);
  expect((await replace(0)).body.code).toBe('STALE_REVISION');expect((await get()).body.revision).toBe(1);
  const formal=await replace(1);expect(formal.status).toBe(200);expect(formal.body.words.map((w:any)=>w.id)).toEqual(draft.body.words.map((w:any)=>w.id));expect(formal.body.input.timing).toBe('needs-alignment');
  const aligned=await request(app).post('/cut/transcript').send({expectedRevision:2,transcript:formal.body.words.map((w:any,i:number)=>({...w,id:'actual-'+i}))});expect(aligned.status).toBe(200);expect(aligned.body.input.timing).toBe('verified');
  const invalid=await request(app).post('/cut/narration/replace').send({expectedRevision:3,path:path.join(dir,'missing.wav')});expect(invalid.status).toBe(409);expect((await get()).body.revision).toBe(3);
 }finally{await rm(dir,{recursive:true,force:true});}
},30000);
