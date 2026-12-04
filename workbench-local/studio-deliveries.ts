import {copyFile,mkdir,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {fileDigest} from './segment-reviews';
import {atomicJson,hash,identity,projectMediaUrl,readOptional,regular,sequential} from './studio-files';
const kind=z.enum(['film','cover','copy']);
const eventSchema=z.object({status:z.enum(['accepted','author-partial','author-complete','published']),basis:z.string().trim().min(1).max(4000),at:z.string()});
type Delivery={id:string;kind:z.infer<typeof kind>;version:string;sha256:string;file:string;url:string;name:string;addedAt:string;events:z.infer<typeof eventSchema>[];editionId?:string};
export async function listRecords<T>(folder:string,name:string):Promise<T[]>{
  let entries;try{entries=await readdir(folder,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  const rows=await Promise.all(entries.filter(e=>e.isDirectory()&&z.uuid().safeParse(e.name).success).map(e=>readOptional<T>(path.join(folder,e.name,name))));
  return rows.filter(r=>r!==null) as T[];
}
export async function registerDelivery(dir:string,data:unknown){
  const input=z.object({path:z.string().min(1),displayName:z.string().trim().max(250).optional(),kind,version:identity,sha256:hash.optional(),editionId:z.uuid().optional()}).parse(data);
  if(!path.isAbsolute(input.path))throw Error('请选择实际交付文件的完整路径');
  const ext=path.extname(input.path).toLowerCase(),allowed={film:['.mp4','.mov','.webm'],cover:['.png','.jpg','.jpeg','.webp'],copy:['.md','.txt','.pdf']};
  if(!allowed[input.kind].includes(ext))throw Error('文件格式与交付类型不符');
  await regular(input.path);
  const id=randomUUID(),folder=path.join(dir,'deliveries',id),file=path.join(folder,'delivery'+ext);
  await mkdir(folder,{recursive:true});await copyFile(input.path,file);
  const sha256=await fileDigest(file);
  if((input.sha256&&input.sha256!==sha256)||await fileDigest(input.path)!==sha256)throw Error('文件内容已变，请重新核对交付版本');
  const entry:Delivery={id,version:input.version,kind:input.kind,sha256,file:path.basename(file),url:projectMediaUrl(dir,file),name:path.basename(input.displayName||input.path),addedAt:new Date().toISOString(),events:[],...(input.editionId?{editionId:input.editionId}:{})};
  await atomicJson(path.join(folder,'record.json'),entry);return entry;
}
export async function deliveryEvent(dir:string,raw:unknown){
  const input=eventSchema.omit({at:true}).extend({id:z.uuid(),sha256:hash}).parse(raw),folder=path.join(dir,'deliveries',input.id),file=path.join(folder,'record.json');
  return sequential(file,async()=>{
    const r=await readOptional<Delivery>(file);
    if(!r||r.sha256!==input.sha256||await fileDigest(path.join(folder,r.file))!==input.sha256)throw Error('验收对象与交付文件不一致');
    if(!r.events.some(e=>e.status===input.status&&e.basis===input.basis)){
      r.events.push({status:input.status,basis:input.basis,at:new Date().toISOString()});await atomicJson(file,r);
    }
    return r;
  });
}
