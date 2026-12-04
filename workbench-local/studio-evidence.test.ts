import {expect,it} from 'vitest';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {captureEvidence,readEvidence} from './evidence-capture';
import {remotionRuntime} from './runtime-paths';

const supported=!!remotionRuntime(process.cwd()).browserExecutable&&existsSync(path.resolve('tools/evidence-capture/node_modules/playwright-core'));
it.skipIf(!supported)('locates both source quotes across inline markup in a high-resolution screenshot',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'studio-evidence-'));
  const server=createServer((_req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<html><title>核对规则</title><body style="margin:0;font:24px sans-serif"><div style="position:absolute;left:80px;top:72px">达到限额需要复核</div><div style="position:absolute;left:510px;top:440px;width:120px">达到<strong>限额</strong>需要复核</div></body></html>');});
  try{
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+(server.address() as {port:number}).port;
    const saved=await captureEvidence(process.cwd(),dir,{url,quote:'达到限额需要复核',supports:'说明复核条件'});
    expect(saved.width).toBe(2880);expect(saved.height).toBe(2000);expect(saved.matches).toHaveLength(2);
    expect(saved.matches[1].rects.length).toBeGreaterThan(1);expect(saved.matches[1].rects[0].x).toBeCloseTo(510/1440,2);
    expect(saved.matches[1].rects[0].y).toBeGreaterThan(.43);expect(await readEvidence(dir,saved.id)).toEqual(saved);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
},30000);
