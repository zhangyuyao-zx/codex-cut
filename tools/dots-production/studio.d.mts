export function describeStoryboardStills(project:string,plan:any):Promise<any[]>;
export function registerStoryboardFrame(input:{project:string;sceneId:string;file:string;reason:string;source:string}):Promise<any>;
export function reviewStoryboardFrames(input:{project:string;basis:string;decisions:{sceneId:string;sha256:string;visualKey?:string;decision:'approve'|'revise';note?:string}[]}):Promise<any>;
