const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png', '.ttf': 'font/ttf' };
const server = http.createServer((req, res) => {
  const file = path.resolve(root, '.' + decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, bytes) => {
    if (err) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(bytes);
  });
});

(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 const checks=[]; const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label);};
 try{
 const page=await browser.newPage({viewport:{width:1500,height:1100}}); const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/app/index.html');
 await page.waitForFunction(()=>window.pdfToolbox);
 await page.evaluate(async()=>{
  const {PDFDocument}=await import('../vendor/pdf-lib.esm.js');
  const doc=await PDFDocument.create();doc.addPage([600,800]).drawText('Original editable text',{x:60,y:700,size:18});
  const a=window.pdfToolbox; await a.importFiles([new File([await doc.save()],'writing-ink.pdf',{type:'application/pdf'})]);
  a.selectTool('write');a.viewer.setLayout('single');a.viewer.setZoom(.9);
 });
 await page.waitForFunction(()=>window.pdfToolbox.viewer.layer?.page);
 const box=await page.locator('.editor__overlay').boundingBox();
 const at=(x,y)=>({x:box.x+x*box.width,y:box.y+y*box.height});
 const click=async(x,y,opts)=>{const p=at(x,y);await page.mouse.click(p.x,p.y,opts);};
 const drag=async(points,hold=0)=>{let p=at(...points[0]);await page.mouse.move(p.x,p.y);await page.mouse.down();for(const q of points.slice(1)){p=at(...q);await page.mouse.move(p.x,p.y);}if(hold)await page.waitForTimeout(hold);await page.mouse.up();await page.waitForTimeout(80);};
 const annots=()=>page.evaluate(()=>window.pdfToolbox.ws.pages[0].annots);
 await click(.3,.3);
 await page.waitForFunction(()=>document.activeElement?.classList.contains('abox__text'));
 await page.keyboard.type('Text exactly where I clicked');await page.keyboard.press('Enter');await page.keyboard.type('Second line');
 let made=(await annots())[0];
 check(Math.abs(made.x-.3)<.005&&Math.abs(made.y-.3)<.005,'Click sets text position');
 check(made.text.includes('Text exactly')&&made.text.includes('Second line'),'Typing immediately edits new box');
 check(made.w>.15&&made.h>.035,'Text box grows with width and multiline content');
 await page.locator('[data-tool="pen"]').click();
 check((await annots())[0].text===made.text,'Leaving Write commits text');
 await page.evaluate(()=>window.pdfToolbox.ws.undo());
 check((await annots())[0].text==='','Undo restores text edit');
 await page.evaluate(()=>window.pdfToolbox.ws.undo());
 check((await annots()).length===0,'Undo removes clicked text box');
 await page.evaluate(()=>window.pdfToolbox.selectTool('write'));
 await click(.2,.4); await page.waitForFunction(()=>document.activeElement?.classList.contains('abox__text'));await page.keyboard.type('After undo');
 await page.locator('[data-tool="pen"]').click();
 check((await annots())[0].text==='After undo','Click after undo targets current page object');
 await page.evaluate(()=>window.pdfToolbox.selectTool('write'));await click(.7,.4,{button:'right'});
 check((await annots()).length===1,'Secondary click creates no text box');await page.evaluate(()=>window.pdfToolbox.selectTool('write'));
 // Use the real take-over tool to create its opaque replacement box.
 await page.getByRole('button',{name:'Take over some text…',exact:true}).click();
 await page.waitForSelector('.pickrun');
 await page.locator('.pickrun').first().click(); await page.waitForTimeout(150);
 check((await annots()).some(a=>a.bgColor&&a.text.includes('Original')),'Take over text supplies opaque editable box');
 check((await annots()).length===2,'Picking existing text does not also create an empty text box');
 await page.locator('[data-tool="pen"]').click();
 check(await page.locator('.ink-swatch').count()===8,'Eight preset pen colors visible');
 await page.getByRole('button',{name:'Blue',exact:true}).click();
 const taken=(await annots()).find(a=>a.bgColor);const y=taken.y+taken.h/2;
 await drag([[taken.x+.01,y],[taken.x+taken.w-.01,y]]);
 let ink=(await annots()).filter(a=>a.role==='ink');
 check(ink.length===1&&ink[0].color==='#2563eb','Blue pen draws across taken-over text');
 check(await page.evaluate(()=>{const root=window.pdfToolbox.viewer.layer.el;const nodes=[...root.children];return nodes.findIndex(n=>n.querySelector('.inkstroke'))>nodes.findIndex(n=>n.classList.contains('abox')&&n.style.backgroundColor);})||await page.evaluate(()=>{const l=window.pdfToolbox.viewer.layer;const a=l.annots.find(a=>a.bgColor),b=l.el.querySelector('[data-id="'+a.id+'"]');const s=[...l.el.children].find(n=>n.querySelector('.inkstroke'));return +s.style.zIndex>+b.style.zIndex;}),'Pen layer above opaque text box');
 await drag([[.15,.55],[.25,.52],[.35,.58],[.45,.55]],750);
 ink=(await annots()).filter(a=>a.role==='ink');check(ink.at(-1).points.length===2,'Holding curved stroke converts to straight line');
 await drag([[.15,.65],[.25,.62],[.35,.68],[.45,.65]]);
 ink=(await annots()).filter(a=>a.role==='ink');check(ink.at(-1).points.length>2,'Quick curved stroke stays curved');
 
 const lineStart=at(.55,.55),lineEnd=at(.8,.55);
 await page.mouse.move(lineStart.x,lineStart.y);await page.mouse.down();await page.mouse.move(lineEnd.x,lineEnd.y+20);await page.waitForTimeout(750);
 check(await page.locator('.inkstroke.is-live').getAttribute('d').then(d=>d.split('L').length===2),'Straight-line preview updates before pointer release');
 await page.mouse.move(lineEnd.x,lineEnd.y);await page.mouse.up();await page.waitForTimeout(80);
 ink=(await annots()).filter(a=>a.role==='ink');check(ink.at(-1).points.length===2&&Math.abs(ink.at(-1).points[1].y-.55)<.005,'Held straight line can be adjusted before release');
 await page.screenshot({path:path.join(__dirname,'output/writing-ink.png')});
 // Sparse two-point strokes exercise segment intersection, not just sample deletion.
 await page.evaluate(async()=>{
  const {makeInk}=await import('./core/annots.js');const a=window.pdfToolbox;
  await a.ws.commit('Eraser fixture',()=>{a.ws.pages[0].annots=a.ws.pages[0].annots.filter(x=>x.role!=='ink');a.ws.pages[0].annots.push(makeInk([{x:.15,y:.6},{x:.85,y:.6}],{color:'#2563eb',width:2}),makeInk([{x:.15,y:.75},{x:.85,y:.75}],{color:'#dc2626',width:2}));},{structural:false});
  window.originalCanvas=a.viewer.frames.get(a.currentPageId).querySelector('canvas');
 });
 await page.getByLabel('Eraser',{exact:true}).check();await page.getByLabel('Eraser mode',{exact:true}).selectOption('partial');
 const before=(await annots()).filter(a=>a.role!=='ink');
 await drag([[.5,.5],[.5,.68]]);
 ink=(await annots()).filter(a=>a.role==='ink');
 check(ink.length===3,'Partial eraser cuts through sparse segment into two pieces');
 check(ink.filter(a=>a.color==='#2563eb').length===2&&ink.filter(a=>a.color==='#dc2626').length===1,'Fragments preserve color and unrelated stroke');
 check(JSON.stringify((await annots()).filter(a=>a.role!=='ink'))===JSON.stringify(before),'Eraser preserves text boxes');
 check(ink.filter(a=>a.color==='#2563eb').every(a=>a.points.every(p=>p.x<.49||p.x>.51)),'Erased interval really removed from stroke geometry');
 await page.keyboard.press('Control+z');await page.waitForTimeout(80);check((await annots()).filter(a=>a.role==='ink').length===2,'One undo restores partial-erased stroke');
 await page.keyboard.press('Control+Shift+z');await page.waitForTimeout(80);check((await annots()).filter(a=>a.role==='ink').length===3,'Redo restores split fragments');
 check(await page.evaluate(()=>window.originalCanvas.isConnected),'Eraser undo/redo keeps original PDF canvas');
 // Export actual PDF and check blue pixels and erased gap against rendered PDF.
 const exported=await page.evaluate(async()=>{
 const {buildPdf}=await import('./core/export.js');const {openDocument}=await import('./core/pdfjs.js');const a=window.pdfToolbox;
 const bytes=await buildPdf(a.ws,a.ws.pages);const pdf=await openDocument(bytes.slice());const p=await pdf.getPage(1);const c=document.createElement('canvas');c.width=600;c.height=800;await p.render({canvasContext:c.getContext('2d'),viewport:p.getViewport({scale:1})}).promise;
 const pixel=(x,y)=>[...c.getContext('2d').getImageData(x,y,1,1).data];const text=(await p.getTextContent()).items.map(x=>x.str).join(' ');const sample={text,left:pixel(180,480),gap:pixel(300,480),right:pixel(420,480),bytes:Array.from(bytes)};await pdf.destroy();return sample;
 });
 check(exported.text.includes('After undo')&&exported.text.includes('Original editable text'),'Export keeps clicked and taken-over text');
 check(exported.left[2]>exported.left[0]+50&&exported.right[2]>exported.right[0]+50,'Export keeps both remaining blue stroke fragments');
 check(exported.gap.slice(0,3).every(n=>n>240),'Export shows genuine erased gap');
 fs.writeFileSync(path.join(__dirname,'output/writing-ink.pdf'),Buffer.from(exported.bytes));
 await page.getByLabel('Eraser mode',{exact:true}).selectOption('whole');await drag([[.3,.5],[.3,.85]]);
 check((await annots()).filter(a=>a.role==='ink').length===1,'Whole-stroke eraser sweeps across multiple strokes from empty area');
 await page.keyboard.press('Control+z');await page.waitForTimeout(80);check((await annots()).filter(a=>a.role==='ink').length===3,'Whole eraser is one undo step');
 const history=await page.evaluate(()=>window.pdfToolbox.ws.history.length);await click(.95,.9);await page.waitForTimeout(60);
 check(await page.evaluate(()=>window.pdfToolbox.ws.history.length)===history,'Erasing empty area creates no undo step');
 await page.getByRole('button',{name:'Green',exact:true}).click();check(!await page.getByLabel('Eraser',{exact:true}).isChecked(),'Color swatch switches back from erasing to pen');
 // Cancel a held pointer without committing a mark.
 const count=(await annots()).length;const pos=at(.6,.85);await page.mouse.move(pos.x,pos.y);await page.mouse.down();await page.mouse.move(pos.x+30,pos.y+10);
 await page.evaluate(()=>window.pdfToolbox.selectTool('viewer'));await page.mouse.up();await page.waitForTimeout(750);
 check((await annots()).length===count,'Switching tool cancels unfinished stroke and hold timer');
 const geometry=await page.evaluate(async()=>{
 const {cutStroke}=await import('./core/ink-erase.js');const line=[{x:.1,y:.5},{x:.9,y:.5}];
 return [cutStroke(line,[{x:.5,y:.8}],10,600,800)===null,
 cutStroke([{x:.5,y:.5}],[{x:.5,y:.5}],10,600,800).length===0,
 cutStroke(line,[{x:.3,y:.5},{x:.7,y:.5}],10,600,800).length===2,
 cutStroke(line,[{x:.1,y:.4},{x:.1,y:.6}],10,600,800).length===1];
 });
 check(geometry.every(Boolean),'Eraser geometry covers near miss, dot, parallel sweep and endpoint');
 
 await page.evaluate(async()=>{
 const {PDFDocument}=await import('../vendor/pdf-lib.esm.js');const doc=await PDFDocument.create();doc.addPage([600,800]);const a=window.pdfToolbox;
 await a.importFiles([new File([await doc.save()],'second.pdf',{type:'application/pdf'})]);a.selectTool('pen');a.viewer.setLayout('continuous');a.viewer.setZoom(.4);a.viewer.setCurrentPage(a.ws.pages[0].id);
 });
 await page.waitForTimeout(200);
 const second=page.locator('.editor__overlay').nth(1);await second.scrollIntoViewIfNeeded();
 // Make the first page current while pointer physically targets the second.
 await page.evaluate(()=>window.pdfToolbox.viewer.setCurrentPage(window.pdfToolbox.ws.pages[0].id));
 const r=await second.boundingBox();await page.mouse.move(r.x+r.width*.3,r.y+r.height*.3);await page.mouse.down();await page.mouse.move(r.x+r.width*.6,r.y+r.height*.35);await page.mouse.up();await page.waitForTimeout(100);
 check(await page.evaluate(()=>window.pdfToolbox.ws.pages[1].annots.some(x=>x.role==='ink')),'Drawing on another visible page commits to that page');
 await page.evaluate(()=>window.pdfToolbox.selectTool('write'));
 const rr=await second.boundingBox();await page.mouse.click(rr.x+rr.width*.3,rr.y+rr.height*.6);await page.waitForFunction(()=>document.activeElement?.isContentEditable);await page.keyboard.type('Second page text');await page.locator('[data-tool="pen"]').click();
 check(await page.evaluate(()=>window.pdfToolbox.ws.pages[1].annots.some(x=>x.text==='Second page text')),'Click-to-write also works on another visible page');
 check(errors.length===0,'No browser JavaScript errors: '+errors.join(';'));
 fs.writeFileSync(path.join(__dirname,'output/writing-ink-results.json'),JSON.stringify({checks},null,2));
 console.log('PASS '+checks.length+' checks');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
