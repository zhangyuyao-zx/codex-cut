import {expect,it} from 'vitest';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import express from 'express';
import {build} from 'esbuild';
import {existsSync} from 'node:fs';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {roughcutRoutes} from './roughcut-routes';
import {installEditionRoutes} from './studio-editions';
import {RenderLane} from './render-lane';
import {remotionRuntime,runtimeCommand} from './runtime-paths';
const uiAvailable=!!remotionRuntime(process.cwd()).browserExecutable&&existsSync(path.resolve('tools/evidence-capture/node_modules/playwright-core'));
it.skipIf(!uiAvailable)('opens all three native entry controls, persists script and replacement, and saves independent edition settings in the UI',async()=>{
 const {chromium}=await import('../tools/evidence-capture/browser.mjs');
 const dir=await mkdtemp(path.join(tmpdir(),'edition-ui-')),root=process.cwd(),cut=path.join(dir,'cut');let server:ReturnType<express.Express['listen']>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
 try{
  const ui=path.join(dir,'ui');await mkdir(ui);await build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import{Roughcut}from ${JSON.stringify(path.join(root,'workbench-local/Roughcut.tsx'))};import{EditionPanel}from ${JSON.stringify(path.join(root,'workbench-local/EditionPanel.tsx'))};import ${JSON.stringify(path.join(root,'workbench-local/style.css'))};const api=async(p,b)=>{const r=await fetch('/api/'+p,{method:b===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)});const d=await r.json();if(!r.ok)throw Error(d.error);return d;};createRoot(document.getElementById('app')).render(location.search.includes('edition')?<div style={{maxWidth:1100,margin:'30px auto',padding:24}}><EditionPanel api={api}/></div>:<Roughcut api={api} token="test"/>);`,resolveDir:root,loader:'tsx'},outfile:path.join(ui,'app.js'),bundle:true,platform:'browser',loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},logLevel:'silent'});
  await writeFile(path.join(ui,'index.html'),'<html><meta charset="utf-8"/><link rel="stylesheet" href="/app.css"/><body><div id="app"></div><script src="/app.js"></script></body></html>');
  const app=express();app.use(express.json());app.use('/api/cut',await roughcutRoutes(cut));app.use('/cut-media',express.static(cut));
  app.get('/api/production/editor/events',(_req,res)=>{res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.write('event: snapshot\ndata: {}\n\n');});
  const router=express.Router(),c={key:'ui-base',plan:{revision:1,scenes:[{id:'scene',title:'第一镜'}],requests:[]},cut:{revision:1,asset:{url:'/cut-media/source.mp4'},preview:{revision:1,url:'/cut-media/preview.mp4'}},props:{duration:30,scenePrograms:[{id:'scene'}]},resolved:{stale:false,issues:[]},segmentReviews:[{sceneId:'scene',from:0,end:30}]};
  await installEditionRoutes({router,root,projectDir:dir,context:async()=>c,lane:new RenderLane(),verifyPreview:async()=>{},assertEditable:async()=>{},notify:()=>{},enforce:async()=>{},render:async()=>{throw Error('UI test does not invoke rendering');}});app.use('/api/production',router);app.use(express.static(ui));app.use((error:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(409).json({error:error.message}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server!.once('listening',resolve));const address=server.address() as any,base='http://127.0.0.1:'+address.port;
  browser=await chromium.launch({executablePath:remotionRuntime(root).browserExecutable,headless:true});const page=await browser.newPage({viewport:{width:1500,height:1050}});const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await page.getByRole('button',{name:'文稿',exact:true}).waitFor();expect(await page.getByRole('button',{name:'真人视频',exact:true}).count()).toBe(1);expect(await page.getByRole('button',{name:'纯旁白',exact:true}).count()).toBe(1);
  await page.getByRole('button',{name:'文稿',exact:true}).click();await page.getByRole('textbox',{name:'开工文稿'}).fill('第一句开始。第二句推进。第三句收束。');await page.getByRole('button',{name:'从文稿开工'}).click();await page.getByText('估时：尚无真实录音。',{exact:false}).waitFor();
  const draft=await(await fetch(base+'/api/cut')).json();expect(draft.input.sentences).toHaveLength(3);
  if(process.env.EDITION_EVIDENCE_DIR){await mkdir(process.env.EDITION_EVIDENCE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.EDITION_EVIDENCE_DIR,'native-script-ui.png'),fullPage:true});}
  const wav=path.join(dir,'formal.wav');await promisify(execFile)(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=duration=1',wav]);await page.locator('label').filter({hasText:'替换正式录音'}).locator('input[type=file]').setInputFiles(wav);await page.getByText('待重对：',{exact:false}).waitFor();
  const formal=await(await fetch(base+'/api/cut')).json();expect(formal.words.map((w:any)=>w.id)).toEqual(draft.words.map((w:any)=>w.id));await page.reload();await page.getByText('待重对：',{exact:false}).waitFor();
  if(process.env.EDITION_EVIDENCE_DIR)await page.screenshot({path:path.join(process.env.EDITION_EVIDENCE_DIR,'native-formal-ui.png'),fullPage:true});
  await page.goto(base+'/?edition');await page.getByRole('heading',{name:'同工程派生',exact:true}).waitFor();await page.getByRole('button',{name:'保存独立设置'}).click();await page.getByRole('button',{name:'生成该版预览'}).waitFor({state:'visible'});
  const editions=await(await fetch(base+'/api/production/studio/editions')).json();expect(editions.editions).toHaveLength(1);expect(editions.editions[0].settings).toMatchObject({format:'portrait',presentation:'faceless'});
  if(process.env.EDITION_EVIDENCE_DIR)await page.screenshot({path:path.join(process.env.EDITION_EVIDENCE_DIR,'edition-settings-ui.png'),fullPage:true});expect(errors).toEqual([]);
 }finally{await browser?.close();server?.closeAllConnections();await new Promise<void>(resolve=>{if(server)server.close(()=>resolve());else resolve();});await rm(dir,{recursive:true,force:true});}
},60000);
