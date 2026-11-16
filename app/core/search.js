/** Document text search. Reads PDF content, never rendered DOM or page canvases. */
import { viewportFor } from './render.js';
import { makeMapper, runBox, orderRows } from './geometry.js';
import { fillDate } from './counter.js';
import { layoutAnnot, anchorOf } from './annots.js';

export const normalizeSearch = text => String(text ?? '').normalize('NFKC').replace(/\u00ad/g, '').toLowerCase().replace(/\s+/g, ' ');

function visibleBox(box, page, mirror = false) {
  const c = page.crop ?? {left:0,top:0,right:1,bottom:1};
  let x=(box.x-c.left)/(c.right-c.left), y=(box.y-c.top)/(c.bottom-c.top);
  const w=box.w/(c.right-c.left), h=box.h/(c.bottom-c.top);
  if (mirror && page.flipX) x=1-x-w;
  if (mirror && page.flipY) y=1-y-h;
  const right=Math.min(1,x+w), bottom=Math.min(1,y+h);
  x=Math.max(0,x); y=Math.max(0,y);
  return right>x && bottom>y ? {x,y,w:right-x,h:bottom-y} : null;
}


/** Stable visual reading order, independent of PDF painting/object order. */
function readingOrder(items, boxOf) {
  return orderRows(items.map((item, index) => {
    const box = boxOf(item);
    return { item, index, left: box.x, mid: box.y + box.h / 2, height: box.h };
  })).flat().map((entry) => entry.item);
}

// Match offsets are normalized; drawing positions refer to the original glyphs.
// Grapheme boundaries preserve ligatures, combining marks and case expansions.
function sourceSpan(text, start, end) {
  let at=0,from=null,to=0,lastSpace=false;
  for(const {segment,index} of new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text)) {
    let value=normalizeSearch(segment);
    if(value===' '&&lastSpace)value='';
    if(value)lastSpace=value.endsWith(' ');
    const next=at+value.length;
    if(next>start&&at<end){if(from===null)from=index;to=index+segment.length;}
    at=next;
    if(at>=end)break;
  }
  return [from??0,to];
}
let metrics;
function advances(text, from, to, font='16px sans-serif') {
  metrics??=document.createElement('canvas').getContext('2d');
  metrics.font=font;
  const full=metrics.measureText(text).width||1;
  return [metrics.measureText(text.slice(0,from)).width/full,
    metrics.measureText(text.slice(0,to)).width/full];
}
function bounds(points,w,h) {
  const xs=points.map(p=>p.x/w),ys=points.map(p=>p.y/h);
  return {x:Math.min(...xs),y:Math.min(...ys),w:Math.max(...xs)-Math.min(...xs),h:Math.max(...ys)-Math.min(...ys)};
}
function sliceRun(text, box, from, to, w, h, font, rtl=false) {
  let [left,right]=advances(text,from,to,font);
  if(rtl)[left,right]=[1-right,1-left];
  if(!box.turned)return {...box,x:box.x+box.w*left,w:box.w*(right-left)};
  const t=box.turned,angle=box.angle*Math.PI/180,cos=Math.cos(angle),sin=Math.sin(angle);
  const point=(x,y)=>({x:t.x*w+cos*x-sin*y,y:t.y*h+sin*x+cos*y});
  return bounds([point(left*t.w*w,0),point(right*t.w*w,0),point(right*t.w*w,t.h*h),point(left*t.w*w,t.h*h)],w,h);
}

/** A compact string plus run ranges, reusable across queries. */
export async function searchPageText(ws, page) {
  const groups = [], source=ws.source(page);
  const {viewport,pdfPage}=await viewportFor(ws,page,1);
  const mapper=makeMapper(viewport,page);
  const covers=(page.annots??[]).filter(a=>a.role!=='ink' && a.bgColor && (a.opacity??1)===1 && !a.rotate);
  const covered=box=>covers.some(a=>box.x>=a.x-.002 && box.y>=a.y-.005
    && box.x+box.w<=a.x+a.w+.002 && box.y+box.h<=a.y+a.h+.005);
  const run=(text,box,mirror=false,locate=null)=> {
    const visible=visibleBox(box,page,mirror);
    return visible && text ? {text:String(text),box:visible,original:box,locate:locate??((from,to)=>[visibleBox(sliceRun(String(text),box,from,to,viewport.width,viewport.height),page,mirror)].filter(Boolean))} : null;
  };
  if (source?.kind==='pdf' && !page.rasterId && pdfPage) {
    const content=await pdfPage.getTextContent();
    const native=[];
    for(const item of content.items) {
      if(!item.str?.trim()) continue;
      const box=runBox(item,viewport,mapper);
      if(covered(box)) continue;
      const style=content.styles[item.fontName];
      const font=box.size+'px '+(style?.fontFamily??'sans-serif');
      const itemRun=run(item.str,box,true,(from,to)=>[visibleBox(sliceRun(item.str,box,from,to,viewport.width,viewport.height,font,item.dir==='rtl'),page,true)].filter(Boolean));
      if(itemRun) native.push(itemRun);
    }
    groups.push(readingOrder(native,r=>r.box));
    // Form values are not part of getTextContent().
    if(!page.meta?.stripAnnots) {
      const annots=await pdfPage.getAnnotations({intent:'display'});
      for(const a of annots) {
        if(a.subtype!=='Widget' || !a.rect || a.fieldType==='Btn' || a.password) continue;
        const value=Array.isArray(a.fieldValue)?a.fieldValue.join(' '):a.fieldValue;
        if(!value) continue;
        const [x1,y1,x2,y2]=viewport.convertToViewportRectangle(a.rect);
        const box={x:Math.min(x1,x2)/viewport.width,y:Math.min(y1,y2)/viewport.height,w:Math.abs(x2-x1)/viewport.width,h:Math.abs(y2-y1)/viewport.height};
        const r=run(value,box,true); if(r) groups.push([r]);
      }
    }
  }
  groups.push(readingOrder((page.ocr?.words??[]).map(word=>run(word.text,word)).filter(Boolean),r=>r.box));
  for(const a of page.annots??[]) {
    if(a.role==='ink'||!a.text||(a.opacity??1)===0) continue;
    const text=fillDate(a.text).replace(/\r\n/g,'\n');
    const r=run(text,a,false,(from,to)=>{
      const layout=layoutAnnot({...a,text,marks:[{start:from,end:to,color:'#ffdd00'}]},viewport.width,viewport.height);
      return layout.lines.flatMap(line=>line.highlights.map(mark=>{
        const points=[[mark.dx,mark.dy],[mark.dx+mark.w,mark.dy],[mark.dx+mark.w,mark.dy+mark.h],[mark.dx,mark.dy+mark.h]]
          .map(([x,y])=>anchorOf(layout,x,y));
        return visibleBox(bounds(points,viewport.width,viewport.height),page);
      })).filter(Boolean);
    });
    if(r) groups.push([r]);
  }
  let text='',display='',ranges=[];
  for(const group of groups) {
    let previous=null;
    if(text) {text+='\u0000';display+='\u0000';} // Never match a phrase across unrelated text boxes.
    for(const r of group) {
      if(previous) {
        const p=previous.original,b=r.original;
        const sameLine=Math.abs(p.y-b.y)<Math.min(p.h,b.h)*.5;
        const touching=sameLine && b.x>=p.x && Math.abs(b.x-p.x-p.w)<Math.min(p.h,b.h)*.15;
        if(!touching && !text.endsWith(' ')) {text+=' ';display+=' ';}
      }
      const shown=r.text.normalize('NFKC').replace(/\u00ad/g,'').replace(/\s+/g,' ');
      const value=shown.toLowerCase(), start=text.length, displayStart=display.length;
      let offsets;
      if(value.length!==shown.length){
        offsets=[];let cursor=0;
        for(const char of shown){for(let n=0;n<char.toLowerCase().length;n++)offsets.push(cursor);cursor+=char.length;}
        offsets.push(shown.length);
      }
      text+=value;display+=shown;
      ranges.push({start,end:text.length,displayStart,offsets,box:r.box,raw:r.text,locate:r.locate});
      previous=r;
    }
  }
  return {text,display,ranges};
}

export function findPageMatches(index, query, pageId) {
  const needle=normalizeSearch(query).trim();
  if(!needle) return [];
  const hits=[];
  for(let at=index.text.indexOf(needle);at!==-1;at=index.text.indexOf(needle,at+needle.length)) {
    const end=at+needle.length;
    const runs=index.ranges.filter(r=>r.start<end && r.end>at);
    if(!runs.length)continue;
    const first=runs[0],last=runs.at(-1);
    const offset=(r,n)=>r.displayStart+(r.offsets?.[n]??n);
    const from=offset(first,at-first.start),to=offset(last,end-last.start);
    const blockStart=index.display.lastIndexOf('\u0000',from-1)+1;
    const boundary=index.display.indexOf('\u0000',to);
    const blockEnd=boundary<0?index.display.length:boundary;
    const left=Math.max(blockStart,from-60),right=Math.min(blockEnd,to+60);
    const boxes=runs.flatMap(r=>{
      const [start,stop]=sourceSpan(r.raw,Math.max(0,at-r.start),Math.min(r.end-r.start,end-r.start));
      return r.locate(start,stop);
    });
    if(!boxes.length)continue;
    hits.push({pageId,boxes:readingOrder(boxes,b=>b),before:(left>blockStart?'…':'')+index.display.slice(left,from),
      match:index.display.slice(from,to),after:index.display.slice(to,right)+(right<blockEnd?'…':'')});
  }
  return readingOrder(hits,hit=>hit.boxes[0]);
}
