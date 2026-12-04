import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {TranscriptWord} from './roughcut-service';
const time=z.number().finite().nonnegative();
export const nativeInputSchema=z.object({mode:z.enum(['script','narration','video']),timing:z.enum(['estimated','needs-alignment','verified']),lineageId:z.string().uuid(),linkedSourceUrls:z.array(z.string().regex(/^\/cut-media\/[A-Za-z0-9._-]+$/)).max(1000),sentences:z.array(z.object({id:z.string().min(1),text:z.string().min(1),startMs:time,endMs:time,wordIds:z.array(z.string().min(1))}).strict()).max(2000),realignmentRequired:z.object({wordIds:z.array(z.string()),reason:z.string()}).strict().optional()}).strict();
export type NativeInput=z.infer<typeof nativeInputSchema>;
export const normalizedSpeech=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
export function draftScript(text:string):{input:NativeInput;words:TranscriptWord[];durationMs:number}{
  if(typeof text!=='string'||!normalizedSpeech(text)||text.length>100000)throw Error('文稿需要 1 至 100000 个字符');
  const sentences=text.split(/\n+/).flatMap(line=>Array.from(new Intl.Segmenter('zh',{granularity:'sentence'}).segment(line)).map(s=>s.segment.trim()).filter(Boolean));
  if(!sentences.length||sentences.length>2000)throw Error('文稿需要 1 至 2000 句');
  const words:TranscriptWord[]=[];let cursor=0;
  const result=sentences.map(text=>{
    const startMs=cursor,id='sentence-'+randomUUID();
    const parts=Array.from(new Intl.Segmenter('zh',{granularity:'word'}).segment(text)).map(s=>s.segment).filter(s=>s.trim());const tokens:string[]=[];
    for(const part of parts){if(!normalizedSpeech(part)&&tokens.length)tokens[tokens.length-1]+=part;else tokens.push(part);}
    const wordIds=tokens.map(token=>{const id='script-'+randomUUID(),duration=Math.max(200,normalizedSpeech(token).length*240);words.push({id,text:token,startMs:cursor,endMs:cursor+duration});cursor+=duration;return id;});
    return{id,text,startMs,endMs:cursor,wordIds};
  });
  return{input:{mode:'script',timing:'estimated',lineageId:randomUUID(),linkedSourceUrls:[],sentences:result},words,durationMs:Math.ceil(cursor*30/1000)*1000/30};
}
export function scaleNativeInput(input:NativeInput,words:TranscriptWord[],durationMs:number,previousDurationMs:number){
  const ratio=durationMs/previousDurationMs;
  return{words:words.map(w=>({...w,startMs:w.startMs*ratio,endMs:Math.min(durationMs,w.endMs*ratio)})),input:{...input,mode:'narration' as const,timing:'needs-alignment' as const,sentences:input.sentences.map(s=>({...s,startMs:s.startMs*ratio,endMs:s.endMs*ratio})),realignmentRequired:{wordIds:words.map(w=>w.id),reason:'已更换正式声音，词时间与动作需按实际录音重新对齐'}}};
}
/** Missing draft tokens remain addressable so existing scenes never lose references. */
export function alignNativeTranscript(input:NativeInput,oldWords:TranscriptWord[],actual:TranscriptWord[]){
  const actualChars:string[]=[],points:{startMs:number;endMs:number;startVerified:boolean;endVerified:boolean}[]=[];
  for(const word of actual){const chars=Array.from(normalizedSpeech(word.text));chars.forEach((c,i)=>{actualChars.push(c);points.push({startMs:word.startMs+(word.endMs-word.startMs)*i/chars.length,endMs:word.startMs+(word.endMs-word.startMs)*(i+1)/chars.length,startVerified:i===0,endVerified:i===chars.length-1});});}
  const oldChars=Array.from(normalizedSpeech(oldWords.map(w=>w.text).join(''))),mapping=new Map<number,number>();
  if(oldChars.join('')===actualChars.join(''))oldChars.forEach((_,i)=>mapping.set(i,i));
  else if(oldChars.length*actualChars.length<=4_000_000){
    // Bounded LCS handles omissions and insertions without matching a repeated word in a later sentence.
    const width=actualChars.length+1,table=new Uint32Array((oldChars.length+1)*width);
    for(let i=oldChars.length-1;i>=0;i--)for(let j=actualChars.length-1;j>=0;j--)
      table[i*width+j]=oldChars[i]===actualChars[j]?1+table[(i+1)*width+j+1]:Math.max(table[(i+1)*width+j],table[i*width+j+1]);
    let i=0,j=0;while(i<oldChars.length&&j<actualChars.length){if(oldChars[i]===actualChars[j]){mapping.set(i,j);i++;j++;}else if(table[(i+1)*width+j]>=table[i*width+j+1])i++;else j++;}
  }
  let offset=0;const missing:string[]=[],inferred:string[]=[];
  const words=oldWords.map(word=>{const chars=Array.from(normalizedSpeech(word.text)),start=offset;offset+=chars.length;
    const at=mapping.get(start);
    if(!chars.length||at===undefined||!chars.every((_,i)=>mapping.get(start+i)===at+i)){missing.push(word.id);return word;}
    if(!points[at].startVerified||!points[at+chars.length-1].endVerified)inferred.push(word.id);
    return{...word,startMs:points[at].startMs,endMs:points[at+chars.length-1].endMs};
  });
  const exact=normalizedSpeech(oldWords.map(w=>w.text).join(''))===actualChars.join('')&&missing.length===0&&inferred.length===0;
  const byId=new Map(words.map(w=>[w.id,w]));
  const next:NativeInput={...input,timing:exact?'verified':'needs-alignment',sentences:input.sentences.map(s=>{const selected=s.wordIds.flatMap(id=>byId.get(id)?[byId.get(id)!]:[]);return{...s,...(selected.length?{startMs:Math.min(...selected.map(w=>w.startMs)),endMs:Math.max(...selected.map(w=>w.endMs))}:{})};})};
  if(exact)delete next.realignmentRequired;else next.realignmentRequired={wordIds:missing.length||inferred.length?[...new Set([...missing,...inferred])]:words.map(w=>w.id),reason:inferred.length?'部分词点由整词时间内插，仍需核对实际声音和动作；保留原引用':'录音与文稿文字不完全一致；保留原引用，请核对未映射词及其动作'};
  return{words,input:next};
}

/** Build sentence anchors for the first real-audio transcript without replacing its word IDs. */
export function sentenceIndex(words:TranscriptWord[]):NativeInput['sentences']{
  const sentences:NativeInput['sentences']=[];let current:TranscriptWord[]=[];
  const flush=()=>{if(!current.length)return;sentences.push({id:'sentence-'+randomUUID(),text:current.map(w=>w.text).join(''),startMs:Math.min(...current.map(w=>w.startMs)),endMs:Math.max(...current.map(w=>w.endMs)),wordIds:current.map(w=>w.id)});current=[];};
  words.forEach((word,i)=>{current.push(word);if(/[。！？!?]$/.test(word.text)||i===words.length-1)flush();});return sentences;
}
