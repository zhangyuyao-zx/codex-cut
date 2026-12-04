import {watch, statSync, realpathSync, type FSWatcher} from 'node:fs';
import {dirname, basename, resolve, sep} from 'node:path';

export type EditorDomain = 'production' | 'cut' | 'source' | 'assets';
export type EditorEvent = {type: 'change'; sequence: number; domains: EditorDomain[]} | {type: 'task'; job: any; sample: any};

/** One service-owned subscription. No project parsing, hashes or media reads on idle. */
export function createEditorEvents(onFileChange?:(file:string)=>void) {
  const listeners = new Set<(event: EditorEvent) => void>();
  const directories = new Map<string, {watcher: FSWatcher; identity: string; targets: Map<string, Set<EditorDomain>>}>();
  const files = new Map<string,{identity:string;domains:Set<EditorDomain>}>();
  const pending = new Set<EditorDomain>();
  let sequence = 0, closed = false, nativeDisabled=false, timer: ReturnType<typeof setTimeout> | undefined, poll:ReturnType<typeof setInterval>|undefined;
  const identity=(file:string)=>{
    try{const info=statSync(file,{bigint:true});return [realpathSync(file),info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].map(String).join(':');}
    catch(error){return 'unavailable:'+(error as NodeJS.ErrnoException).code;}
  };
  const emit = (event: EditorEvent) => {for (const listener of listeners) listener(event);};
  const changed = (domain: EditorDomain) => {
    if (closed) return;
    sequence++;
    pending.add(domain);
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const domains = [...pending]; pending.clear();
      emit({type: 'change', sequence, domains});
    }, 60);
    timer.unref();
  };
  type FileRecord={identity:string;domains:Set<EditorDomain>};
  function reconcile(file:string,record:FileRecord,additional:Iterable<EditorDomain>=[]){
    const current=identity(file);
    if(current===record.identity)return;
    record.identity=current;
    onFileChange?.(file);
    for(const domain of new Set([...record.domains,...additional]))changed(domain);
  }
  let cursor:MapIterator<[string,FileRecord]>|undefined;
  function startPolling(){
    if(poll||closed)return;
    // Native events are fast but may be coalesced or dropped during an atomic
    // replacement, including after a directory is moved. Bound work per tick.
    poll=setInterval(()=>{
      const budget=nativeDisabled?files.size:Math.min(files.size,80);
      for(let i=0;i<budget;i++){
        cursor??=files.entries();
        let item=cursor.next();
        if(item.done){cursor=files.entries();item=cursor.next();}
        if(item.done)break;
        reconcile(...item.value);
      }
    },650);
    poll.unref();
  }
  function fallback() {
    if(closed||nativeDisabled)return;
    nativeDisabled=true;
    for(const item of directories.values())item.watcher.close();directories.clear();
    startPolling();
  }
  function observe(input: string, domain: EditorDomain = 'source') {
    if (closed) return;
    const file = resolve(input);
    const record=files.get(file)??{identity:identity(file),domains:new Set<EditorDomain>()};
    record.domains.add(domain);files.set(file,record);
    if(nativeDisabled)return;
    // Observe the parent too: atomic rename and directory/symlink replacement
    // must keep working after the original inode disappears.
    let directory = dirname(file);
    try {if (statSync(file).isDirectory()) add(file, '*', domain);} catch { /* A missing resolution candidate is still observed at its parent. */ }
    while (true) {
      try {if (statSync(directory).isDirectory()) break;} catch {}
      const parent = dirname(directory); if (parent === directory) return; directory = parent;
    }
    const target = directory === dirname(file) ? basename(file) : '*';
    add(directory, target, domain);
    if(dirname(directory)!==directory)add(dirname(directory),basename(directory),domain);
  }
  function add(directory: string, target: string, domain: EditorDomain) {
    if(nativeDisabled||closed)return;
    let item = directories.get(directory);
    let identity: string;
    try {const info = statSync(directory, {bigint: true}); identity = `${info.dev}:${info.ino}`;} catch {return;}
    const priorTargets = item?.targets;
    if (item && item.identity !== identity) {item.watcher.close(); directories.delete(directory); item = undefined;}
    if (!item) {
      try {
        const targets = priorTargets ?? new Map<string, Set<EditorDomain>>();
        const watcher = watch(directory, {persistent: false}, (_event, name) => {
          const domains=new Set<EditorDomain>();
          const affected=name===null?[...targets.values()]:[targets.get('*'),targets.get(String(name))];
          for(const set of affected)for(const domain of set??[])domains.add(domain);
          if(!domains.size)return;
          const eventPath=name===null?directory:resolve(directory,String(name));
          const record=files.get(eventPath);
          if(record){reconcile(eventPath,record,domains);return;}
          // A parent observation is a witness for its children. Other files
          // in that parent may change without invalidating a selected clip.
          if(!targets.has('*')){
            for(const [file,entry] of files)if(file.startsWith(eventPath+sep))reconcile(file,entry);
            return;
          }
          onFileChange?.(eventPath);for(const domain of domains)changed(domain);
        });
        item = {watcher, identity, targets}; directories.set(directory, item);
        watcher.on('error', () => {
          watcher.close();fallback();
        });
      } catch {fallback();return;}
    }
    const domains = item.targets.get(target) ?? new Set<EditorDomain>();
    domains.add(domain); item.targets.set(target, domains);
  }
  return {
    observe, changed,
    get sequence() {return sequence;},
    subscribe(listener: (event: EditorEvent) => void) {
      listeners.add(listener);startPolling();
      return ()=>{listeners.delete(listener);if(!listeners.size&&!nativeDisabled&&poll){clearInterval(poll);poll=undefined;cursor=undefined;}};
    },
    task(job: any, sample: any) {if (!closed) emit({type: 'task', job: job ? {...job} : null, sample: sample ? {...sample} : null});},
    close() {closed = true; if (timer) clearTimeout(timer);if(poll)clearInterval(poll); for (const {watcher} of directories.values()) watcher.close(); directories.clear();files.clear(); listeners.clear();},
  };
}
