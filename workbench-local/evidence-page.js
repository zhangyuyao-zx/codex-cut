// Runs inside the isolated capture browser. DOM ranges retain positions across inline elements and line wraps.
window.locateEvidenceQuote = function (quote) {
  const groups = new Map();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const parent = node.parentElement;
    if (!parent || parent.closest('script,style,noscript,template,[hidden]') || !parent.getClientRects().length) continue;
    const block = parent.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,figcaption,div,section,body');
    if (!groups.has(block)) groups.set(block, []);
    groups.get(block).push(node);
  }
  const matches=[];
  const wanted=quote.replace(/\s+/g,'');
  if(!wanted)return matches;
  for(const nodes of groups.values()){
    let normalized='';const positions=[];
    for(const node of nodes)for(let i=0;i<node.length;i++){
      const ch=node.textContent[i];if(/\s/.test(ch))continue;
      normalized+=ch;positions.push([node,i]);
    }
    let start=0;
    while(start<normalized.length && matches.length<100){
      const at=normalized.indexOf(wanted,start);if(at<0)break;
      start=at+wanted.length;
      const first=positions[at],last=positions[start-1],range=document.createRange();
      range.setStart(first[0],first[1]);range.setEnd(last[0],last[1]+1);
      const boxes=[];
      for(const rect of range.getClientRects()){
        if(rect.width<1||rect.height<1)continue;
        const x=rect.x+scrollX,y=rect.y+scrollY;
        if(boxes.some(b=>Math.abs(b.x-x)<1&&Math.abs(b.y-y)<1&&Math.abs(b.w-rect.width)<1))continue;
        boxes.push({x,y,w:rect.width,h:rect.height});
      }
      if(boxes.length)matches.push({text:range.toString(),context:normalized.slice(Math.max(0,at-42),start+42),rects:boxes});
    }
  }
  return matches;
};
