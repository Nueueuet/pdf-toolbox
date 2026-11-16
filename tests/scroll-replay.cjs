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
(async () => {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const browser = await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1500,height:1000}});
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(()=>window.pdfToolbox);
    const checks = [], check = (ok,text)=>{if(!ok)throw new Error(text);checks.push(text);};
    const log = JSON.parse(fs.readFileSync(process.argv[2],'utf8') /* node scroll-replay.cjs <scroll-log.json> */);
    const zeros = log.entries.filter(e=>e.type==='wheel' && e.ms>=13050 && e.ms<36513);
    check(zeros.length===178 && zeros.every(e=>!e.deltaX && !e.deltaY && !e.deltaZ), 'Failure segment contains 178 zero-distance events');
    await page.evaluate(async()=>{
      const {PDFDocument} = await import('../vendor/pdf-lib.esm.js');
      const doc = await PDFDocument.create(); doc.addPage([1600,900]);
      await window.pdfToolbox.importFiles([new File([await doc.save()],'wide.pdf',{type:'application/pdf'})]);
      const a=window.pdfToolbox; a.selectTool('viewer'); a.viewer.setZoom(2);
      a.viewer.scroller.scrollLeft=500;
    });
    const original = await page.locator('.viewer__scroll').evaluate(s=>s.scrollLeft);
    const observed = await page.evaluate(events=>{
      const a=window.pdfToolbox, s=a.viewer.scroller;
      for(const e of events) {
        const event = new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaX:e.deltaX,deltaY:e.deltaY,deltaZ:e.deltaZ,deltaMode:e.deltaMode});
        for(const key of ['wheelDeltaX','wheelDeltaY','wheelDelta']) if (e[key]!=null) Object.defineProperty(event,key,{value:e[key]});
        s.dispatchEvent(event);
      }
      return s.scrollLeft;
    },zeros);
    check(original===observed,'Replaying recorded zero signals does not invent a direction or move the page');
    const box=await page.locator('.viewer__scroll').boundingBox();
    await page.mouse.click(box.x+300,box.y+250);
    await page.mouse.wheel(100,0);
    await page.waitForFunction(before=>window.pdfToolbox.viewer.scroller.scrollLeft>=before+99,original);
    check(true,'Valid horizontal browser input works immediately after the recorded failure sequence');
    const other = await browser.newPage();
    await other.setContent('<p>Focus comparison</p>'); await other.bringToFront(); await page.bringToFront();
    const before=await page.locator('.viewer__scroll').evaluate(s=>s.scrollLeft);
    await page.mouse.click(box.x+300,box.y+250); await page.mouse.wheel(-100,0);
    await page.waitForFunction(before=>window.pdfToolbox.viewer.scroller.scrollLeft<=before-99,before);
    check(true,'Valid sideways input also works after a focus change and click');
    check(await page.getByRole('button',{name:'Open in browser viewer',exact:true}).count()===0,'Rejected external viewer button is absent');
    await other.close();
    console.log(JSON.stringify({passed:checks.length,checks,limitation:'Synthetic replay tests application handling, not the Logitech driver state or physical thumb wheel.'},null,2));
  } finally {await browser.close();server.close();}
})().catch(error=>{console.error(error);server.close();process.exitCode=1;});