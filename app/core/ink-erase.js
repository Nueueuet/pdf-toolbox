import { inkBounds } from './annots.js';
import { pageSize } from './workspace.js';
import { uid } from '../util/format.js';

// Clip a line segment against each capsule swept by the circular eraser.
// Work in page points so a round nib remains round on non-square pages.
function disk(a, d, c, r) {
  const x=a.x-c.x, y=a.y-c.y, A=d.x*d.x+d.y*d.y;
  if (A < 1e-16) return x*x+y*y <= r*r ? [0,1] : null;
  const B=2*(x*d.x+y*d.y), C=x*x+y*y-r*r, det=B*B-4*A*C;
  if (det < 0) return null;
  const lo=Math.max(0,(-B-Math.sqrt(det))/(2*A)), hi=Math.min(1,(-B+Math.sqrt(det))/(2*A));
  return hi > lo ? [lo,hi] : null;
}
function band(value, velocity, lo, hi) {
  if (Math.abs(velocity)<1e-12) return value>=lo && value<=hi ? [0,1] : null;
  const a=(lo-value)/velocity, b=(hi-value)/velocity;
  const left=Math.max(0,Math.min(a,b)), right=Math.min(1,Math.max(a,b));
  return right>left ? [left,right] : null;
}
function capsule(a,d,p,q,r) {
  const ranges=[disk(a,d,p,r),disk(a,d,q,r)].filter(Boolean);
  const dx=q.x-p.x,dy=q.y-p.y,len=Math.hypot(dx,dy);
  if (len>1e-8) {
    const ux=dx/len,uy=dy/len,x=a.x-p.x,y=a.y-p.y;
    const along=band(x*ux+y*uy,d.x*ux+d.y*uy,0,len);
    const across=band(-x*uy+y*ux,-d.x*uy+d.y*ux,-r,r);
    if (along && across) {
      const lo=Math.max(along[0],across[0]), hi=Math.min(along[1],across[1]);
      if(hi>lo) ranges.push([lo,hi]);
    }
  }
  return ranges;
}
export function cutStroke(points, sweep, radius, w, h) {
  const physical=p=>({x:p.x*w,y:p.y*h});
  const erase=sweep.map(physical), path=points.map(physical);
  if (!erase.length || !path.length) return null;
  if (erase.length===1) erase.push(erase[0]);
  if (path.length===1) path.push(path[0]);
  let changed=false, current=[], pieces=[];
  const flush=()=>{if(current.length>1) pieces.push(current);current=[];};
  for(let i=1;i<path.length;i++) {
    const a=path[i-1], b=path[i], d={x:b.x-a.x,y:b.y-a.y};
    const cuts=[];
    for(let j=1;j<erase.length;j++) cuts.push(...capsule(a,d,erase[j-1],erase[j],radius));
    cuts.sort((x,y)=>x[0]-y[0]);
    const merged=[];
    for(const range of cuts) {
      const last=merged.at(-1);
      if(last && range[0]<=last[1]+1e-9) last[1]=Math.max(last[1],range[1]); else merged.push([...range]);
    }
    const point=t=>({x:(a.x+d.x*t)/w,y:(a.y+d.y*t)/h});
    const append=(lo,hi)=>{
      if(hi-lo<1e-9) return;
      const from=point(lo),to=point(hi),last=current.at(-1);
      if(last && Math.hypot((last.x-from.x)*w,(last.y-from.y)*h)>1e-6) flush();
      if(!current.length) current.push(from);
      current.push(to);
    };
    let cursor=0;
    for(const [lo,hi] of merged) { changed=true; append(cursor,lo); flush(); cursor=hi; }
    append(cursor,1);
  }
  flush();
  return changed ? pieces : null;
}
export function eraseInkGesture(page, points, style) {
  const {w,h}=pageSize(page), result=[];
  let changed=false;
  for(const annot of page.annots) {
    if(annot.role!=='ink') {result.push(annot);continue;}
    const pieces=cutStroke(annot.points,points,(style.eraseSize??16)/2+(annot.width??2)/2,w,h);
    if(pieces===null) {result.push(annot);continue;}
    changed=true;
    if(style.eraseMode==='partial') for(const part of pieces) result.push({...annot,id:uid('an'),points:part,...inkBounds(part)});
  }
  return changed ? result : null;
}
