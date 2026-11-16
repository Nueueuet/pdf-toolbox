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
 const checks=[];const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label);};
 try {
 const page=await browser.newPage({viewport:{width:1500,height:1000}});const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/app/index.html');
 await page.waitForFunction(()=>window.pdfToolbox);
 await page.evaluate(async()=>{
   const {PDFDocument}=await import('../vendor/pdf-lib.esm.js');const {makeAnnot}=await import('./core/annots.js');
   const doc=await PDFDocument.create();
   for(let n=1;n<=150;n++){
     const p=doc.addPage([600,800]);p.drawText('PAGE '+n,{x:40,y:750,size:18});
     if(n===148)p.drawText('Late needle BÜRO',{x:370,y:60,size:16});
     if(n===150){
       p.drawText('late needle again',{x:70,y:650,size:16});
       p.drawText('Architecture',{x:70,y:400,size:16});p.drawText('plan',{x:165,y:400,size:16});
     }
   }
   const field=doc.getForm().createTextField('reference');field.setText('FormReference');
   field.addToPage(doc.getPage(146),{x:50,y:350,width:200,height:35});
   const a=window.pdfToolbox;await a.importFiles([new File([await doc.save()],'long.pdf',{type:'application/pdf'})]);
   a.ws.pages[145].annots.push(makeAnnot({text:'AddedSearchNote',x:.2,y:.3,w:.4,h:.1}));
   a.ws.pages[144].ocr={words:[{text:'OCRReference',x:.2,y:.5,w:.25,h:.03}]};
   a.selectTool('viewer');a.viewer.setLayout('single');a.viewer.setZoom(1);
 });
 await page.waitForTimeout(250);
 check(await page.evaluate(()=>!window.pdfToolbox.viewer.frames.has(window.pdfToolbox.ws.pages[147].id)),'Late page has no rendered frame in single-page view');
 const search=async(text)=>{
   await page.keyboard.press('Control+f');await page.locator('#documentSearch').fill(text);
   await page.waitForFunction(q=>{const s=window.pdfToolbox.documentSearch;return !s.busy&&s.input.value===q&&s.done===s.total;},text);
   await page.waitForTimeout(50);
 };
 await search('LATE needle');
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===2),'Search finds both matches on previously unrendered pages 148 and 150');
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.done===150),'Every page indexed independently of render state');
 check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[147].id),'First match opens page 148 in single-page mode');
 check(await page.locator('.search-hit.is-current').count()>0,'Active match is highlighted');
 check(await page.evaluate(()=>document.activeElement.id==='documentSearch'),'Search retains keyboard focus after navigation');
 
 check(await page.locator('.search-result').count()===2,'All matches appear in the results overview');
 const preview=await page.locator('.search-result').first().innerText();
 check(preview.includes('Page 148')&&preview.includes('PAGE 148')&&preview.includes('BÜRO'),'Results show page number and original-case context before and after match');
 check(await page.locator('.search-result mark').first().innerText()==='Late needle','Search term highlighted separately inside context');
 await page.locator('.search-result').nth(1).click();
 check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[149].id),'Clicking a result jumps directly to its page');
 await page.locator('.search-result').first().click();
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.active===0),'Clicking an earlier result navigates backwards');
 await page.locator('#documentSearch').focus();

 await page.keyboard.press('Enter');check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[149].id),'Enter advances to page 150');
 await page.keyboard.press('Enter');check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[147].id),'Next match wraps around');
 await page.keyboard.press('Shift+Enter');check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[149].id),'Shift+Enter navigates backwards');
 await page.keyboard.press('F3');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.active===0),'F3 advances search');
 await page.keyboard.press('Shift+F3');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.active===1),'Shift+F3 goes backwards');
 await page.keyboard.press('Escape');
 check(await page.locator('.document-search').isHidden()&&await page.locator('.search-hit').count()===0,'Escape closes search and clears highlights');
 for(const layout of ['continuous','single']){
   await page.evaluate(layout=>window.pdfToolbox.viewer.setLayout(layout),layout);
   await search('büro');
   check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Case-insensitive umlaut search in '+layout+' view');
 }
 for(const view of ['pages','files']){
   await page.keyboard.press('Escape');
   await page.evaluate(view=>{const a=window.pdfToolbox;a.showGrid();a.grid.setView(view);},view);
   await search('late needle');
   check(await page.evaluate(()=>window.pdfToolbox.mode==='viewer'&&window.pdfToolbox.documentSearch.hits.length===2),'Ctrl+F works from '+view+' overview and opens the matching page');
 }
 
 await search('PAGE');
 check(await page.locator('.search-result').count()===150,'Overview contains every match in the long PDF');
 await page.locator('.search-result').nth(149).click();
 check(await page.evaluate(()=>window.pdfToolbox.viewer.currentPageId===window.pdfToolbox.ws.pages[149].id),'Last result in scrollable list is reachable');
 await page.keyboard.press('Shift+F3');
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.active===148),'Keyboard navigation updates selection after clicking a result');
 await page.screenshot({path:path.join(__dirname,'output/document-search-overview.png')});

 await search('Architecture plan');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Phrase search spans separate PDF text runs');
 await search('AddedSearchNote');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Added text is searchable');
 await page.evaluate(()=>{window.pdfToolbox.ws.pages[145].annots[0].text='LivePanelEdit';});
 await search('LivePanelEdit');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Live property edits refresh cached text without a history event');
 await page.evaluate(()=>{window.pdfToolbox.ws.pages[145].annots[0].text='AddedSearchNote';});
 await search('OCRReference');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Existing OCR text is searchable');
 await search('FormReference');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Form values are searchable');
 await search('NoSuchTerm');check(await page.locator('.document-search__status').innerText()==='No matches','No matches shown only after complete scan');
 await search('late needle');
 await page.evaluate(async()=>{const a=window.pdfToolbox;await a.ws.commit('Remove late page',()=>a.ws.pages.splice(149,1));});
 await page.waitForFunction(()=>{const s=window.pdfToolbox.documentSearch;return !s.busy&&s.done===149;});
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Removing a page invalidates search results');
 await page.evaluate(()=>window.pdfToolbox.ws.undo());
 await page.waitForFunction(()=>{const s=window.pdfToolbox.documentSearch;return !s.busy&&s.done===150;});
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===2),'Undo restores searchable page');
 await page.locator('#documentSearch').fill('late');await page.locator('#documentSearch').fill('AddedSearchNote');
 await page.waitForFunction(()=>{const s=window.pdfToolbox.documentSearch;return !s.busy&&s.hits.length===1&&s.hits[0].pageId===window.pdfToolbox.ws.pages[145].id;});
 check(true,'Rapid query changes cannot publish stale results');
 // Simulate one unreadable page; other pages must still be searched, with explicit partial status.
 await page.evaluate(()=>{const s=window.pdfToolbox.documentSearch;s.cache.clear();const doc=window.pdfToolbox.ws.source(window.pdfToolbox.ws.pages[0]).doc;window.realGetPage=doc.getPage.bind(doc);doc.getPage=n=>n===80?Promise.reject(Error('fixture read error')):window.realGetPage(n);});
 await search('late needle');
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===2&&window.pdfToolbox.documentSearch.errors===1),'Unreadable page does not hide matches in the rest of the document');
 check((await page.locator('.document-search__status').innerText()).includes('Incomplete'),'Incomplete search clearly reported');
 await page.evaluate(()=>{const a=window.pdfToolbox;a.ws.source(a.ws.pages[0]).doc.getPage=window.realGetPage;a.documentSearch.cache.clear();});
 await search('büro');await page.screenshot({path:path.join(__dirname,'output/document-search.png')});
 // Search itself must neither dirty the PDF nor add undo entries.
 const state=await page.evaluate(()=>({state:window.pdfToolbox.ws.documentState(),history:window.pdfToolbox.ws.history.length}));
 await search('PAGE 100');
 check(await page.evaluate(before=>window.pdfToolbox.ws.documentState()===before.state&&window.pdfToolbox.ws.history.length===before.history,state),'Searching and highlighting do not modify the document or history');
 // Editing while search is open invalidates its cached annotation text.
 await page.evaluate(async()=>{const a=window.pdfToolbox;await a.ws.commit('Change note',()=>a.ws.pages[145].annots[0].text='ChangedNote',{structural:false});});
 await search('ChangedNote');check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===1),'Changed annotation text refreshes the index');

 // Annotations are searched literally and snippets never parse document text as HTML.
 await page.evaluate(async()=>{const {makeAnnot}=await import('./core/annots.js');const a=window.pdfToolbox;
 await a.ws.commit('Literal note',()=>a.ws.pages[0].annots.push(makeAnnot({text:'Before [a.*] <img src=x onerror=bad()> after',x:.1,y:.3,w:.8,h:.1})),{structural:false});});
 await search('[a.*]');
 check(await page.locator('.search-result').count()===1,'Search punctuation is literal, not a regular expression');
 check(await page.locator('.search-result img').count()===0&&(await page.locator('.search-result').innerText()).includes('<img'),'Context snippets treat document content as text');
 await page.evaluate(()=>{const a=window.pdfToolbox;a.viewer.setZoom(3);});
 check(await page.locator('.search-hit.is-current').count()>0,'Search highlighting survives zoom changes');
 await page.evaluate(()=>window.pdfToolbox.selectTool('write'));
 await page.keyboard.press('Control+f');
 check(await page.locator('.document-search').isVisible(),'Ctrl+F remains available in the Write tool');
 await search('late needle');
 await page.evaluate(async()=>{const a=window.pdfToolbox;await a.ws.commit('Rotate target',()=>a.ws.pages[147].rotate=90);});
 await page.waitForFunction(()=>!window.pdfToolbox.documentSearch.busy&&window.pdfToolbox.documentSearch.hits.length===2);
 check(await page.locator('.search-hit.is-current').count()>0,'Rotated target remains searchable and highlighted');
 // Clip away both matches; the search must not claim hits outside the visible crop.
 await page.evaluate(async()=>{const a=window.pdfToolbox;await a.ws.commit('Crop matches',()=>{a.ws.pages[147].crop={left:0,top:0,right:.03,bottom:.03};a.ws.pages[149].crop={left:0,top:0,right:.03,bottom:.03};});});
 await page.waitForFunction(()=>!window.pdfToolbox.documentSearch.busy&&window.pdfToolbox.documentSearch.done===150);
 check(await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.length===0),'Completely cropped-away text excluded from results');

 await page.evaluate(()=>window.pdfToolbox.ws.reset());
 check(await page.locator('.document-search').isHidden(),'Reset closes search and clears old document state');

 // Reproduce a header serialized AFTER the body, plus mixed text sources.
 await page.evaluate(async()=>{
   const {PDFDocument,StandardFonts}=await import('../vendor/pdf-lib.esm.js');
   const {makeAnnot}=await import('./core/annots.js');
   const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica),p=doc.addPage([600,800]);
   p.drawText('Before needle after',{x:60,y:580,size:16,font});
   p.drawText('needle footer',{x:60,y:40,size:16,font});
   p.drawText('needle right',{x:340,y:350,size:16,font});
   p.drawText('needle left',{x:60,y:350,size:16,font});
   p.drawText('needle header',{x:60,y:700,size:16,font}); // stored last, visually first
   const a=window.pdfToolbox;await a.importFiles([new File([await doc.save()],'reading-order.pdf',{type:'application/pdf'})]);
   a.ws.pages[0].annots.push(makeAnnot({text:'Before needle after\nsecond needle tail',x:.1,y:.01,w:.6,h:.08,size:14,padding:0}));
   a.ws.pages[0].ocr={words:[{text:'OCR needle context',x:.1,y:.18,w:.35,h:.03}]};
   window.expectedNeedle={x:(60+font.widthOfTextAtSize('Before ',16))/600,w:font.widthOfTextAtSize('needle',16)/600};
   a.selectTool('viewer');a.viewer.setLayout('single');a.viewer.setZoom(1);
 });
 await page.locator('[data-tool="search"]').click();
 check(await page.locator('#panelBody .document-search').isVisible(),'Search is a normal tool with its panel on the right');
 check(await page.locator('#findBtn').count()===0,'Old topbar popup trigger removed');
 check(await page.locator('.document-search').evaluate(el=>getComputedStyle(el).position!=='fixed'),'Search UI is not a floating popup');
 await page.locator('#documentSearch').fill('needle');
 await page.waitForFunction(()=>!window.pdfToolbox.documentSearch.busy&&window.pdfToolbox.documentSearch.hits.length===8);
 let positions=await page.evaluate(()=>window.pdfToolbox.documentSearch.hits.map(h=>h.boxes[0]));
 check(positions.every((b,i)=>i===0||b.y>=positions[i-1].y-.001),'All matches sorted top to bottom across PDF, OCR and added text');
 check(positions[2].y<.15,'PDF header stored last appears before body results');
 check(positions[5].x<positions[6].x&&Math.abs(positions[5].y-positions[6].y)<.002,'Same-row results sorted left to right despite reversed storage order');
 check(positions[0].w<.2&&positions[1].w<.2&&positions[1].y>positions[0].y,'Multiline annotation marks only matching words on their own lines');
 check(await page.evaluate(()=>{const h=window.pdfToolbox.documentSearch.hits[4].boxes[0],e=window.expectedNeedle;return Math.abs(h.x-e.x)<.004&&Math.abs(h.w-e.w)<.004;}),'PDF highlight excludes prefix and suffix and follows measured word width');
 check(await page.locator('.search-result').nth(4).innerText().then(s=>s.includes('Before')&&s.includes('after')),'Context retained in result preview');
 await page.locator('.search-result').nth(4).click();
 check(await page.evaluate(()=>window.pdfToolbox.activeToolId==='search'),'Selecting a result keeps Search active in the right panel');
 await page.screenshot({path:path.join(__dirname,'output/search-panel-0.9.63.png')});
 await page.locator('[data-tool="save"]').click();
 check(await page.locator('.document-search').count()===0&&await page.locator('.search-hit').count()===0,'Switching tools removes search panel and markers');
 await page.keyboard.press('Control+f');
 await page.waitForFunction(()=>!window.pdfToolbox.documentSearch.busy&&window.pdfToolbox.activeToolId==='search');
 check(await page.locator('#documentSearch').inputValue()==='needle','Ctrl+F reopens Search with the previous query');
 await page.evaluate(()=>window.pdfToolbox.setCompact(true,{remember:false}));
 await page.keyboard.press('Control+f');
 check(await page.evaluate(()=>!window.pdfToolbox.compact),'Ctrl+F reveals collapsed side panels');
 await page.keyboard.press('Escape');
 check(await page.evaluate(()=>window.pdfToolbox.activeToolId==='viewer'),'Escape exits Search without a popup');

 check(errors.length===0,'No uncaught browser errors: '+errors.join(';'));
 fs.writeFileSync(path.join(__dirname,'output/document-search-results.json'),JSON.stringify({passed:checks.length,checks},null,2));
 console.log('PASS '+checks.length+' checks');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
