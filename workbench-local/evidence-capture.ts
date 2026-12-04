import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {runtimeCommand,remotionRuntime} from './runtime-paths';
import {fileDigest} from './segment-reviews';
import {atomicJson,projectMediaUrl,regular} from './studio-files';
const exec=promisify(execFile);
const source=z.object({url:z.url().optional(),imagePath:z.string().min(1).optional(),quote:z.string().trim().max(1800),supports:z.string().trim().min(1).max(2000),title:z.string().trim().max(400).optional()});
export const normalizedBox=z.object({x:z.number().min(0).max(1),y:z.number().min(0).max(1),w:z.number().positive().max(1),h:z.number().positive().max(1)}).refine(b=>b.x+b.w<=1.00001&&b.y+b.h<=1.00001,'选区超出原图');
export type Box=z.infer<typeof normalizedBox>;
export type Evidence={id:string;sha256:string;url:string;source:string;title:string;supports:string;quote:string;width:number;height:number;createdAt:string;matches:{text:string;context:string;rects:Box[]}[]};
async function imageSize(file:string){
  const {stdout}=await exec(runtimeCommand('ffprobe'),['-v','error','-show_entries','stream=codec_name,width,height','-of','json',file]);
  const stream=JSON.parse(stdout).streams?.[0];
  if(!stream||!['png','mjpeg','webp'].includes(stream.codec_name)||!(stream.width>0&&stream.height>0))throw Error('请选择 PNG、JPEG 或 WebP 图片');
  return {width:Number(stream.width),height:Number(stream.height)};
}
export async function captureEvidence(root:string,dir:string,raw:unknown):Promise<Evidence>{
  const input=source.parse(raw);
  if(!input.imagePath&&!input.url)throw Error('需要原网页链接或截图');
  if(input.url&&!['http:','https:'].includes(new URL(input.url).protocol))throw Error('网页需要 HTTP 或 HTTPS 链接');
  const id=randomUUID(),folder=path.join(dir,'evidence',id),file=path.join(folder,'snapshot.png');
  await mkdir(folder,{recursive:true});let matches:Evidence['matches']=[],title=input.title??'',original=input.url??'本地图像';
  if(input.imagePath){
    if(!path.isAbsolute(input.imagePath))throw Error('需要原始截图的完整路径');
    await regular(input.imagePath);await imageSize(input.imagePath);
    await exec(runtimeCommand('ffmpeg'),['-nostdin','-loglevel','error','-i',input.imagePath,'-frames:v','1','-update','1',file]);
    title||=path.basename(input.imagePath);
  }else{
    const {chromium}=await import('../tools/evidence-capture/browser.mjs').catch(()=>{throw Error('网页取证需要浏览器组件，请在源码目录运行 npm run setup:evidence');});
    const executablePath=remotionRuntime(root).browserExecutable;
    const browser=await chromium.launch({...(executablePath?{executablePath}:{}),headless:true});
    try{
      const page=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:2,acceptDownloads:false,serviceWorkers:'block'});
      await page.route('**/*',route=>/^(https?:|data:|blob:)/i.test(route.request().url())?route.continue():route.abort());
      await page.goto(input.url!,{waitUntil:'domcontentloaded',timeout:30000});
      await page.evaluate(()=>Promise.race([document.fonts.ready,new Promise<void>(done=>setTimeout(done,3500))]));await page.waitForLoadState('load',{timeout:5000}).catch(()=>{});
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.evaluate(await readFile(fileURLToPath(new URL('./evidence-page.js',import.meta.url)),'utf8'));
      const rawMatches=await page.evaluate((q:string)=>(window as any).locateEvidenceQuote(q),input.quote);
      const size=await page.evaluate(()=>({width:Math.max(document.documentElement.scrollWidth,innerWidth),height:Math.max(document.documentElement.scrollHeight,innerHeight)}));
      if(size.width*size.height*4>90_000_000)throw Error('页面过长，请提供包含目标段落的原始截图');
      await page.screenshot({path:file,fullPage:true,animations:'disabled',timeout:30000});
      matches=rawMatches.map((hit:any)=>({...hit,rects:hit.rects.map((r:Box)=>({x:Math.max(0,r.x/size.width),y:Math.max(0,r.y/size.height),w:Math.min(r.w,size.width-r.x)/size.width,h:Math.min(r.h,size.height-r.y)/size.height})).filter((r:Box)=>normalizedBox.safeParse(r).success)})).filter((hit:any)=>hit.rects.length);
      original=page.url();title||=await page.title();
    }finally{await browser.close();}
  }
  const result={id,sha256:await fileDigest(file),url:projectMediaUrl(dir,file),source:original,title,supports:input.supports,quote:input.quote,...await imageSize(file),createdAt:new Date().toISOString(),matches};
  await atomicJson(path.join(folder,'source.json'),result);return result;
}
export async function readEvidence(dir:string,id:string):Promise<Evidence>{
  z.uuid().parse(id);const folder=path.join(dir,'evidence',id);
  const data:Evidence=JSON.parse(await readFile(path.join(folder,'source.json'),'utf8'));
  if(data.id!==id||await fileDigest(path.join(folder,'snapshot.png'))!==data.sha256)throw Error('来源快照已变化，请重新取证');
  return data;
}
