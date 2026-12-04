import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,writeFile,lstat} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';

export const hash=z.string().regex(/^[a-f0-9]{64}$/);
export const identity=z.string().trim().min(1).max(200);
export async function readOptional<T>(file:string):Promise<T|null>{
  try { return JSON.parse(await readFile(file,'utf8')) as T; }
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
}
export async function atomicJson(file:string,value:unknown){
  await mkdir(path.dirname(file),{recursive:true});
  const temporary=file+'.'+randomUUID()+'.tmp';
  await writeFile(temporary,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
  await rename(temporary,file);
}
export function projectMediaUrl(dir:string,file:string){
  const relative=path.relative(dir,file);
  if(!relative||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('文件不在当前工程');
  return '/production-media/'+relative.split(path.sep).map(encodeURIComponent).join('/');
}
export async function regular(file:string){
  const info=await lstat(file);if(!info.isFile()||!info.size)throw Error('需要非空普通文件');
}
const queues=new Map<string,Promise<void>>();
export async function sequential<T>(file:string,work:()=>Promise<T>):Promise<T>{
  const previous=queues.get(file)??Promise.resolve();
  const result=previous.then(work);
  const marker=result.then(()=>{},()=>{});
  queues.set(file,marker);
  try{return await result;}finally{if(queues.get(file)===marker)queues.delete(file);}
}
