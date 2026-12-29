import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const root=path.resolve(import.meta.dirname,'..');
const fixture=JSON.parse(await fs.readFile(path.join(root,'test/fixtures/host-detail-tabs.json'),'utf8'));
let apiFixture=fixture;
const playwrightRoot=process.env.HOST_MONITOR_PLAYWRIGHT_ROOT;
const require=createRequire(playwrightRoot?path.join(path.resolve(playwrightRoot),'package.json'):import.meta.url);
const {chromium}=require('playwright');
const screenshotDir=process.env.HOST_MONITOR_SCREENSHOT_DIR;
const regressionCase=process.env.HOST_MONITOR_REGRESSION_CASE;
if(screenshotDir)await fs.mkdir(screenshotDir,{recursive:true});
const mime:Record<string,string>={'.html':'text/html','.js':'text/javascript','.css':'text/css'};
const server=http.createServer(async(req,res)=>{
 try{
  const pathname=new URL(req.url??'/',`http://${req.headers.host}`).pathname;
  if(pathname==='/api/fleet'){res.setHeader('content-type','application/json');res.end(JSON.stringify(apiFixture));return;}
  if(pathname==='/api/events'){res.setHeader('content-type','application/json');res.end(JSON.stringify({events:[
   {host:'linux-a',at:'2026-10-03T09:59:00.000Z',type:'attention',kind:'service',title:'Worker failed',severity:'error'},
   {host:'linux-a',at:'2026-10-03T09:58:00.000Z',type:'recovered',kind:'probe',title:'Probe recovered',severity:'warning'}
  ]}));return;}
  const file=path.join(root,'public',pathname==='/'?'index.html':pathname.slice(1));
  const bytes=await fs.readFile(file);res.setHeader('content-type',mime[path.extname(file)]??'application/octet-stream');res.end(bytes);
 }catch{res.statusCode=404;res.end();}
});
server.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
const address=server.address();if(!address||typeof address==='string')throw Error('test server did not bind');
const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
const url=`http://127.0.0.1:${address.port}`;

async function verifyHostHistory(){
 const staleNotice='The monitor server is temporarily unreachable; the data on this page may be stale.';
 const actual:unknown[]=[];
 const expected:unknown[]=[];
 for(const viewport of [{width:1440,height:1000},{width:390,height:844}]){
  apiFixture=fixture;
  const page=await browser.newPage({locale:'en-US',viewport});
  const errors:string[]=[];
  page.on('pageerror',(error:Error)=>errors.push(error.message));
  const card=(name:string)=>page.locator(`#hosts [data-host="${name}"] .host`);
  const heading=page.locator('#host-title:visible');
  const updated=page.locator('#updated');
  const disks=page.locator('#disk-panel:visible');
  const checkHost=async(step:string,host:string,fragment:string,noticeVisible?:boolean)=>{
   const label=`${viewport.width}px ${step}`;
   actual.push({
    label,
    cards:await page.locator('#hosts .host.selected[aria-pressed="true"] .host-name').allTextContents(),
    fragment:new URL(page.url()).hash,
    heading:await heading.textContent(),
    noticeVisible:noticeVisible===undefined?undefined:await page.getByText(staleNotice,{exact:true}).isVisible(),
   });
   expected.push({label,cards:[host],fragment,heading:host,noticeVisible});
  };
  const traverse=(direction:'back'|'forward')=>page.evaluate((direction:'back'|'forward')=>new Promise<void>((resolve,reject)=>{
   const browserWindow=globalThis as any;
   const previousURL=browserWindow.location.href;
   const timeout=setTimeout(()=>reject(new Error(`No fragment change after ${direction}`)),5000);
   function onHashChange(event:{oldURL:string}){
    if(event.oldURL!==previousURL)return;
    browserWindow.removeEventListener('hashchange',onHashChange);
    clearTimeout(timeout);
    resolve();
   }
   browserWindow.addEventListener('hashchange',onHashChange);
   browserWindow.history[direction]();
  }),direction);

  try{
   await page.goto(url);
   await card('linux-a').click();
   await checkHost('first card click','linux-a','#linux-a');
   await card('android-a').click();
   await checkHost('second card click','android-a','#android-a');
   await page.locator('#tab-disks').click();

   await traverse('back');
   await checkHost('Back','linux-a','#linux-a');
   if(screenshotDir)await page.screenshot({path:path.join(screenshotDir,`history-back-${viewport.width}.png`),fullPage:true});
   assert.equal(await disks.count(),1);
   await traverse('back');
   await checkHost('Back to empty fragment','linux-a','');
   await traverse('forward');
   await checkHost('Forward to first host','linux-a','#linux-a');
   await traverse('forward');
   await checkHost('Forward to second host','android-a','#android-a');
   assert.equal(await disks.count(),1);

   const previousUpdate=await updated.textContent();
   apiFixture={...fixture,serverTime:'2026-10-03T10:01:00.000Z'};
   await page.waitForFunction((previous:string)=>(globalThis as any).document.querySelector('#updated')?.textContent!==previous,previousUpdate);
   await checkHost('background refresh','android-a','#android-a');
   assert.equal(await disks.count(),1);

   await page.route('**/api/fleet',(route:any)=>route.fulfill({status:503}));
   await page.getByText(staleNotice,{exact:true}).waitFor();
   await traverse('back');
   await checkHost('Back after failed poll','linux-a','#linux-a',true);
   await traverse('forward');
   await checkHost('Forward after failed poll','android-a','#android-a',true);
   await page.unroute('**/api/fleet');
   await page.getByText(staleNotice,{exact:true}).waitFor({state:'hidden'});
   await checkHost('recovered poll','android-a','#android-a',false);

   await page.goto(`${url}/?direct#android-a`);
   await card('android-a').waitFor();
   await checkHost('direct fragment','android-a','#android-a');
   await page.reload();
   await card('android-a').waitFor();
   await checkHost('reload','android-a','#android-a');
   assert.equal(await disks.count(),1);
   await page.goto(`${url}/?fallback#unknown-host`);
   await card('linux-a').waitFor();
   await checkHost('unknown fragment','linux-a','#unknown-host');
   assert.deepEqual(errors,[]);
  }finally{await page.close();}
 }
 assert.deepEqual(actual,expected,'host card and visible heading should follow the current fragment');
 console.log(`Host history browser check passed in Chrome ${browser.version()} at 1440×1000 and 390×844`);
}

try{
 if(regressionCase==='history')await verifyHostHistory();
 else{
 const page=await browser.newPage({locale:'zh-TW',viewport:{width:1440,height:1000}});const errors:string[]=[];page.on('pageerror',(error:Error)=>errors.push(error.message));
 if(regressionCase==='r4')apiFixture={...fixture,defaultOrder:['agentless-a','linux-a','android-a']};
 await page.goto(url);await page.locator('#hosts .host').first().waitFor();
 if(regressionCase){
  if(regressionCase==='r1'){
   await page.getByRole('tab',{name:'工作階段'}).click();
   await page.getByRole('tab',{name:'工作階段'}).focus();
   await page.waitForResponse((response:any)=>new URL(response.url()).pathname==='/api/fleet');await page.waitForTimeout(100);
   const activeId=await page.evaluate(()=>(globalThis as any).document.activeElement?.id);
   assert.equal(activeId,'tab-agents','poll should preserve the focused tab');
  }else if(regressionCase==='r2'){
   await page.getByRole('tab',{name:'工作階段'}).click();const filters=page.locator('#agent-session-filters');
   await filters.getByRole('tab',{name:/全部/}).focus();await page.keyboard.press('ArrowRight');
   const working=filters.getByRole('tab',{name:/工作中/});assert.equal(await working.getAttribute('aria-selected'),'true');
   assert.equal(await working.evaluate((node:any)=>node===(globalThis as any).document.activeElement),true,'filter arrow navigation should retain focus after redraw');
   await page.keyboard.press('ArrowRight');const waiting=filters.getByRole('tab',{name:/等待 \/ 待命/});
   assert.equal(await waiting.getAttribute('aria-selected'),'true','a second arrow should advance to the next filter');
   assert.equal(await waiting.evaluate((node:any)=>node===(globalThis as any).document.activeElement),true);
  }else if(regressionCase==='r3'){
   await page.getByRole('tab',{name:'服務'}).click();await page.locator('.tab-order-menu summary').click();
   const left=page.getByRole('button',{name:'將選取的分頁向左移動'});await left.click();await left.click();
   assert.deepEqual(await page.locator('#host-tabs [role=tab]').evaluateAll((nodes:any[])=>nodes.map(node=>node.dataset.tab)),['agents','disks','services','checks','events'],'repeated move-left actions should follow the current saved order');
  }else if(regressionCase==='r4'){
   await page.locator('#host-filters').getByRole('tab',{name:/正常/}).click();
   assert.deepEqual(await page.locator('#hosts .host-slot').evaluateAll((nodes:any[])=>nodes.map(node=>node.dataset.host)),['agentless-a','android-a']);
   const first=page.locator('#hosts .host-slot[data-host="agentless-a"] .host-grip');await first.focus();await page.keyboard.press('ArrowRight');
   const keyboardOrder=await page.evaluate(()=>(globalThis as any).JSON.parse((globalThis as any).localStorage.getItem('host-monitor.hostOrder')));
   await page.evaluate(()=>(globalThis as any).localStorage.removeItem('host-monitor.hostOrder'));await page.reload();
   await page.locator('#host-filters').getByRole('tab',{name:/正常/}).click();
   const source=page.locator('#hosts .host-slot[data-host="android-a"] .host-grip'),target=page.locator('#hosts .host-slot[data-host="agentless-a"]');
   const sourceBox=await source.boundingBox(),targetBox=await target.boundingBox();assert.ok(sourceBox&&targetBox);
   await page.mouse.move(sourceBox.x+sourceBox.width/2,sourceBox.y+sourceBox.height/2);await page.mouse.down();
   await page.mouse.move(targetBox.x+5,targetBox.y+5,{steps:4});await page.mouse.up();
   const pointerOrder=await page.evaluate(()=>(globalThis as any).JSON.parse((globalThis as any).localStorage.getItem('host-monitor.hostOrder')));
   assert.deepEqual({keyboardOrder,pointerOrder},{keyboardOrder:['android-a','linux-a','agentless-a'],pointerOrder:['android-a','linux-a','agentless-a']},'keyboard and pointer reordering under a filter should preserve the hidden host slot');
  }else throw Error(`unknown regression case: ${regressionCase}`);
  console.log(`Regression ${regressionCase} passed`);
 }else{
 if(screenshotDir){await page.screenshot({path:path.join(screenshotDir,'desktop.png'),fullPage:true});await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(screenshotDir,'mobile.png'),fullPage:true});await page.setViewportSize({width:1440,height:1000});}
 await page.getByRole('tablist',{name:'主機詳情區段'}).waitFor();
 const tabs=page.locator('#host-tabs [role=tab]');
 assert.deepEqual(await tabs.allTextContents(),['工作階段','磁碟容量','功能檢查與最近錯誤','最近事件','服務']);
 assert.equal(await page.locator('#attention').isVisible(),true);
 await page.locator('#host-filters').getByRole('tab',{name:/需要關注/}).click();assert.equal(await page.locator('#hosts .host').count(),1);
 await page.locator('#host-filters').getByRole('tab',{name:/全部/}).click();assert.equal(await page.locator('#hosts .host').count(),3);
 for(const tab of await tabs.all()){
  await tab.click();assert.equal(await tab.getAttribute('aria-selected'),'true');
  const panel=page.locator(`#${await tab.getAttribute('aria-controls')}`);assert.equal(await panel.isVisible(),true);
 }
 await page.getByRole('tab',{name:'工作階段'}).click();
 await page.locator('#agent-session-filters').getByRole('tab',{name:/工作中/}).click();assert.equal(await page.locator('#agent-sessions .agent-session:visible').count(),2);
 await page.locator('#agent-session-filters').getByRole('tab',{name:/等待 \/ 待命/}).click();assert.equal(await page.locator('#agent-sessions .agent-session:visible').count(),5);
 await page.locator('#agent-session-filters').getByRole('tab',{name:/全部/}).click();assert.equal(await page.locator('#agent-sessions .agent-session:visible').count(),8);
 await page.getByRole('tab',{name:'服務'}).click();
 await page.locator('#service-filters').getByRole('tab',{name:/需要關注/}).click();assert.equal(await page.locator('#services tr').count(),1);
 await page.locator('#service-filters').getByRole('tab',{name:/全部/}).click();assert.equal(await page.locator('#services tr').count(),3);
 await page.getByRole('tab',{name:'功能檢查與最近錯誤'}).click();
 // The fixture's journal count has no raised journal card, so its row is information, not attention.
 const checkCategories=[{filter:/通過/,name:'Ready'},{filter:/需要關注/,name:'Search'},{filter:/資訊/,name:'worker.service'}];
 const shownChecks=async(filter:RegExp)=>{
  await page.locator('#checks-filters').getByRole('tab',{name:filter}).click();
  const names:string[]=await page.locator('#checks .check').evaluateAll((nodes:any[])=>nodes.map(node=>node.firstChild.textContent));
  return checkCategories.map(check=>check.name).filter(name=>names.includes(name));
 };
 for(const {filter,name} of checkCategories)assert.deepEqual(await shownChecks(filter),[name],`checks filter ${filter} should show only its own category`);
 assert.deepEqual(await shownChecks(/全部/),checkCategories.map(check=>check.name),'the All filter should show every check');
 await page.getByRole('tab',{name:'磁碟容量'}).click();
 await page.locator('#disk-filters').getByRole('tab',{name:/警告/}).click();assert.equal(await page.locator('#disks .disk').count(),1);
 assert.doesNotMatch(await page.locator('#disks .disk').innerText(),/inode/);
 await page.locator('#disk-filters').getByRole('tab',{name:/全部/}).click();assert.equal(await page.locator('#disks .disk').count(),3);
 assert.match(await page.locator('#disks .disk').first().innerText(),/inode 使用率 0%/);
 await page.locator('#disk-filters').getByRole('tab',{name:/嚴重/}).click();
 assert.match(await page.locator('#disks .disk').innerText(),/\/tmp.*4%.*inode 使用率 100%/s);
 await page.getByRole('tab',{name:'最近事件'}).click();
 await page.locator('#events-filters').getByRole('tab',{name:/需要關注/}).click();assert.equal(await page.locator('#events .event').count(),1);
 await page.locator('#events-filters').getByRole('tab',{name:/全部/}).click();assert.equal(await page.locator('#events .event').count(),2);
 await page.keyboard.press('ArrowRight');
 assert.deepEqual(await page.locator('#host-tabs [role=tab][aria-selected=true]').count(),1);
 await page.locator('.tab-order-menu summary').click();await page.getByRole('button',{name:'將選取的分頁向左移動'}).click();
 const beforeDrag=await tabs.allTextContents();await page.getByRole('tab',{name:'磁碟容量'}).dragTo(page.getByRole('tab',{name:'服務'}));
 const draggedOrder=await tabs.allTextContents();assert.notDeepEqual(draggedOrder,beforeDrag,'desktop drag should reorder tabs');
 await page.reload();await page.getByRole('tablist',{name:'主機詳情區段'}).waitFor();assert.deepEqual(await tabs.allTextContents(),draggedOrder,'tab order should persist');
 await page.locator('.tab-order-menu summary').click();
 await page.getByRole('button',{name:'重設分頁順序'}).click();
 await page.getByRole('tab',{name:'工作階段'}).click();await page.reload();await page.getByRole('tablist',{name:'主機詳情區段'}).waitFor();
 assert.equal(await page.getByRole('tab',{name:'工作階段'}).getAttribute('aria-selected'),'true','last selected tab should persist');
 await page.setViewportSize({width:390,height:844});
 assert.ok(await page.evaluate(()=>(globalThis as any).document.documentElement.scrollWidth<=(globalThis as any).innerWidth),'390px viewport has horizontal page overflow');
 assert.ok(await page.locator('#agent-sessions .session-title').evaluateAll((nodes:Array<{scrollWidth:number;clientWidth:number}>)=>nodes.every(node=>node.scrollWidth<=node.clientWidth)),'session titles should wrap instead of clipping');
 await page.locator('.tab-order-menu summary').click();
 await page.getByRole('button',{name:'將選取的分頁向右移動'}).waitFor();
 await page.getByRole('tab',{name:'工作階段'}).waitFor();
 if(screenshotDir){await page.locator('.tab-order-menu summary').click();await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:path.join(screenshotDir,'desktop.png'),fullPage:true});await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(screenshotDir,'mobile.png'),fullPage:true});}
 await page.locator('#hosts .host').filter({hasText:'agentless-a'}).click();
 assert.equal(await page.evaluate(()=>(globalThis as any).location.hash),'#agentless-a','host hash should remain the deep link');
 assert.equal(await page.getByRole('tab',{name:/工作階段/}).count(),0,'agentless host should hide sessions tab');
 assert.equal(await page.getByRole('tab',{name:/Services/}).count(),0,'agentless host should hide empty services tab');
 assert.deepEqual(errors,[]);
 console.log('Fixture-backed host tabs browser check passed at 1440px and 390px');
 }
 }
}finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
if(!regressionCase){for(const name of ['r1','r2','r3','r4','history']){
 const result=spawnSync(process.execPath,[process.argv[1]],{encoding:'utf8',env:{...process.env,HOST_MONITOR_REGRESSION_CASE:name}});
 if(result.stdout)process.stdout.write(result.stdout);if(result.stderr)process.stderr.write(result.stderr);
 if(result.status!==0)throw Error(`Regression ${name} failed with status ${result.status??'unknown'}`);
}}
