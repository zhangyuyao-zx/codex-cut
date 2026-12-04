import {createHash} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {atomicJson,readOptional} from './studio-files';
import {rendererSourceIdentity} from './renderer-source-identity';
import {createContentDigester} from './cut-media-identity';
import type {ExternalSceneModules,SceneModuleControl,SceneModuleDetail} from './scene-modules';
export const objectLayout=z.object({id:z.string().regex(/^[a-zA-Z][\w-]{0,48}$/),label:z.string().trim().min(1).max(120),
  kind:z.enum(['text','image','video','shape']),value:z.string().max(2000).default(''),mediaId:z.string().max(200).optional(),wordId:z.string().max(512).optional(),
  x:z.number().min(0).max(1),y:z.number().min(0).max(1),w:z.number().positive().max(1),h:z.number().positive().max(1),fontSize:z.number().min(12).max(240).default(60)}).strict();
const layoutSchema=z.object({id:z.string().regex(/^designed-[a-f0-9-]{36}$/),title:z.string().trim().min(1).max(200),objects:z.array(objectLayout).min(1).max(35)}).strict();
export async function saveObjectLayout(dir:string,title:string,objects:unknown){
  const content={title:title.trim(),objects:z.array(objectLayout).min(1).max(35).parse(objects)};
  const key=createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0,32);
  const id='designed-'+[key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20)].join('-');
  const layout=layoutSchema.parse({id,...content});
  if(new Set(layout.objects.map(o=>o.id)).size!==layout.objects.length)throw Error('每个物件需要独立标识');
  await atomicJson(path.join(dir,'object-layouts',id+'.json'),layout);return id;
}
export function createObjectProvider(root:string,dir:string):ExternalSceneModules{
  const folder=path.join(dir,'object-layouts'),modulePath=path.join(root,'workbench-local/scenes/AuthoredObjects.tsx'),digest=createContentDigester();
  async function detail(id:string):Promise<SceneModuleDetail|undefined>{
    if(!/^designed-[a-f0-9-]{36}$/.test(id))return;
    const saved=await readOptional(path.join(folder,id+'.json'));if(!saved)return;
    const layout=layoutSchema.parse(saved);
    const controls:SceneModuleControl[]=[{key:'paper',label:'底色',type:'color',default:'#f4f1e8'},{key:'ink',label:'主色',type:'color',default:'#263b35'},
      {key:'geometry',label:'原始物件布局',type:'text',default:JSON.stringify(layout.objects.map(({id,kind,x,y,w,h,fontSize})=>({id,kind,x,y,w,h,fontSize})))}];
    const objects=layout.objects.map(o=>{
      const value='value_'+o.id,cue='cue_'+o.id;
      controls.push({key:value,label:o.label,type:'text',default:o.kind==='image'||o.kind==='video'?o.mediaId??'':o.value},{key:cue,label:o.label+'的动作词',type:'text',default:o.wordId??''});
      return {id:o.id,label:o.label,kind:o.kind,parameters:[value,cue],canvas:{transform:true,visibility:true,reorder:true,...(o.kind==='text'?{text:value}:{})}};
    });
    return {id,label:layout.title,entry:'AuthoredObjects.tsx',modulePath,moduleUrl:'/@fs'+modulePath,exportName:'AuthoredObjects',
      sourceHash:createHash('sha256').update(JSON.stringify(layout)).update(await rendererSourceIdentity(root,modulePath,digest)).digest('hex'),controls,objects,acceptsMaterials:true};
  }
  return {detail,async list(){
    let names:string[];try{names=await readdir(folder);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
    return (await Promise.all(names.filter(f=>f.endsWith('.json')).sort().map(f=>detail(f.slice(0,-5))))).filter((s):s is SceneModuleDetail=>!!s);
  }};
}
