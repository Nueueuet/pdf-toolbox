import {h} from '../util/dom.js';
import {searchPageText,findPageMatches} from '../core/search.js';

/** One search for every surface; page text is indexed independently of painting. */
export class DocumentSearch {
  constructor(app) {
    this.app=app; this.cache=new Map(); this.hits=[]; this.active=-1; this.token=0;
    this.input=h('input#documentSearch.input',{type:'search',placeholder:'Find in document…','aria-label':'Find in document',
      oninput:()=>this.schedule(),onkeydown:event=>{
        if(event.key==='Enter'){event.preventDefault();event.stopPropagation();this.move(event.shiftKey?-1:1);}
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();this.close();}
      }});
    this.status=h('span.document-search__status',{role:'status','aria-live':'polite'},'Search all pages');
    this.previous=h('button.btn.btn--icon',{type:'button','aria-label':'Previous match',title:'Previous match (Shift+Enter)',onclick:()=>this.move(-1)},'↑');
    this.next=h('button.btn.btn--icon',{type:'button','aria-label':'Next match',title:'Next match (Enter)',onclick:()=>this.move(1)},'↓');
    this.results=h('div.document-search__results',{'aria-label':'Search results'});
    this.bar=h('section.document-search',{hidden:true,'aria-label':'Document search'},h('div.document-search__row',
      this.input,this.previous,this.next,h('button.btn.btn--icon',{type:'button','aria-label':'Close search',onclick:()=>this.close()},'×')),
      this.status,this.results,h('small', 'Searches every page, including pages not yet displayed. Scans need OCR.'));
    const changed=()=>{
      this.cache.clear(); this.hits=[];this.active=-1;this.token++;this.results.replaceChildren();
      app.viewer.setSearchHits([]);
      if(!app.ws.pageCount){this.suspend();this.input.value='';}
      else if(!this.bar.hidden)this.schedule();
    };
    app.ws.on('pages',changed);app.ws.on('ocr',changed);
  }
  panel(ctx) {
    this.bar.hidden=false;
    ctx.onClose(()=>this.suspend());
    queueMicrotask(()=>{
      if(this.app.activeToolId!=='search')return;
      this.input.focus();this.input.select();
      if(this.input.value)this.schedule();else this.update();
    });
    return this.bar;
  }
  open() {
    if(!this.app.ws.pageCount)return;
    if(this.app.compact)this.app.setCompact(false,{remember:false});
    if(this.app.activeToolId!=='search')this.app.selectTool('search');
    else {
      this.input.focus();this.input.select();
      if(this.input.value)this.schedule();
    }
  }
  suspend() {
    this.bar.hidden=true;this.token++;clearTimeout(this.timer);this.busy=false;
    this.app.viewer.setSearchHits([]);
  }
  close() {
    this.suspend();
    if(this.app.activeToolId==='search'&&this.app.ws.pageCount)this.app.selectTool('viewer');
  }
  schedule() {
    clearTimeout(this.timer);this.token++;this.hits=[];this.active=-1;this.results.replaceChildren();
    this.app.viewer.setSearchHits([]);this.busy=!!this.input.value.trim();
    this.status.textContent=this.busy?'Searching all pages…':'Search all pages';
    this.previous.disabled=this.next.disabled=true;
    this.timer=setTimeout(()=>this.search(),180);
  }
  async search() {
    const token=++this.token, query=this.input.value.trim(), pages=[...this.app.ws.pages];
    this.hits=[];this.active=-1;this.errors=0;this.busy=!!query;this.done=0;this.total=pages.length;
    if(!query){this.busy=false;this.update();return;}
    for(const page of pages) {
      if(token!==this.token||this.bar.hidden)return;
      try {
        const signature=JSON.stringify([page.srcId,page.srcIndex,page.base,page.rotate,page.crop,page.rasterId,
          page.flipX,page.flipY,page.meta?.stripAnnots,page.ocr?.words,page.annots?.filter(a=>a.role!=='ink')]);
        const cached=this.cache.get(page.id);
        let index=cached?.signature===signature?cached.index:null;
        if(!index){index=await searchPageText(this.app.ws,page);if(token!==this.token)return;this.cache.set(page.id,{signature,index});}
        this.hits.push(...findPageMatches(index,query,page.id));
      } catch(error) {
        if(token!==this.token)return;
        this.errors++; console.warn('Could not search a PDF page',error);
      }
      this.done++;this.update();
      // Let typing, cancelling and document edits interrupt even a cached long PDF.
      if(this.done%8===0) await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(token!==this.token)return;
    this.busy=false;this.renderResults();this.update();
    if(this.hits.length) this.move(1);
  }
  update() {
    this.previous.disabled=this.next.disabled=this.busy||!this.hits.length;
    if(this.busy){this.status.textContent='Searching '+this.done+' / '+this.total+' pages…';return;}
    if(!this.input.value.trim()){this.status.textContent='Search all pages';return;}
    const current=this.hits[this.active];
    this.status.textContent=this.hits.length
      ? (this.active+1)+' / '+this.hits.length+(current?' · Page '+(this.app.ws.indexOf(current.pageId)+1):'')
      : 'No matches';
    if(this.errors)this.status.textContent+=' · Incomplete: '+this.errors+' page(s) could not be read';
  }
  renderResults() {
    const fragment=document.createDocumentFragment();
    this.hits.forEach((hit,index)=>{
      fragment.append(h('button.search-result',{type:'button',onclick:()=>this.activate(index)},
        h('span.search-result__page','Page '+(this.app.ws.indexOf(hit.pageId)+1)),
        h('span.search-result__snippet',hit.before,h('mark',hit.match),hit.after)));
    });
    this.results.replaceChildren(fragment);
  }
  move(delta) {
    if(this.busy||!this.hits.length)return;
    this.activate((this.active+delta+this.hits.length)%this.hits.length);
  }
  activate(index) {
    if(this.busy||!this.hits[index])return;
    this.active=index;
    for(const [i,row] of [...this.results.children].entries()){
      row.classList.toggle('is-current',i===index);row.setAttribute('aria-current',String(i===index));
    }
    const row=this.results.children[index];
    if(row){
      const bounds=this.results.getBoundingClientRect(),rect=row.getBoundingClientRect();
      if(rect.top<bounds.top)this.results.scrollTop+=rect.top-bounds.top;
      else if(rect.bottom>bounds.bottom)this.results.scrollTop+=rect.bottom-bounds.bottom;
    }
    const hit=this.hits[this.active],app=this.app;
    // From Pages/Files, open the matching page; within the viewer keep the tool.
    if(app.mode!=='viewer'){app.currentPageId=hit.pageId;app.showViewer();}
    app.viewer.setSearchHits(this.hits,this.active);
    app.viewer.goTo(hit.pageId);
    const frame=app.viewer.frames.get(hit.pageId),mark=frame?.querySelector('.search-hit.is-current');
    if(mark){
      const target=mark.getBoundingClientRect(),view=app.viewer.scroller.getBoundingClientRect();
      app.viewer.scroller.scrollLeft+=target.left+target.width/2-view.left-view.width/2;
      app.viewer.scroller.scrollTop+=target.top+target.height/2-view.top-view.height/2;
    }
    this.update();
  }
}
