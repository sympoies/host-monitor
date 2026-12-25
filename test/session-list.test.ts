import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';import {translate,loadLanguage,saveLanguage,timeLocale,htmlLang} from '../public/i18n.ts';
import {parseSessionList,projectSessions} from '../src/sessions.ts';
// Collected CLI rows go through the collector and server projections into the actual dashboard renderer, on a small DOM fixture.
class Element{
 children:Element[]=[];dataset:Record<string,string>={};className='';hidden=false;title='';innerHTML='';attributes:Record<string,string>={};
 textContent:string;constructor(text=''){this.textContent=text;}
 append(...nodes:Element[]){this.children.push(...nodes);}replaceChildren(...nodes:Element[]){this.children=nodes;this.textContent='';}
 setAttribute(name:string,value:string){this.attributes[name]=value;}addEventListener(){}querySelectorAll():Element[]{return [];}
 get text():string{return [this.textContent,...this.children.map(node=>node.text)].filter(Boolean).join(' ');}
 find(className:string):Element|undefined{return this.className.split(' ').includes(className)?this:this.children.map(node=>node.find(className)).find(Boolean);}
}
const now='2026-10-03T10:00:00Z';
function render(sessions:unknown[],locale='en'):Element[]{
 const roots=new Map<string,Element>(),root=(id:string)=>{if(!roots.has(id))roots.set(id,new Element());return roots.get(id)!;};
 const document={getElementById:root,createElement:()=>new Element(),createTextNode:(text:string)=>new Element(text),querySelectorAll:()=>[],documentElement:{},title:'',body:{dataset:{}}};
 const context=vm.createContext({document,navigator:{languages:[locale]},translate,loadLanguage,saveLanguage,timeLocale,htmlLang,location:{hash:''},localStorage:{getItem:()=>null},loadTabState:()=>({selected:'agents',order:[]}),DEFAULT_TAB_ORDER:[],fetch:()=>new Promise(()=>{}),addEventListener:()=>{},setInterval:()=>{},Map,Date});
 vm.runInContext(stripTypeScriptTypes(fs.readFileSync(new URL('../public/app.ts',import.meta.url),'utf8')).replace(/^import .*$/gm,''),context,{filename:'dashboard.js'});
 vm.runInContext(`fleet={serverTime:'${now}',hosts:[]}`,context);
 (context.renderSessions as (host:unknown)=>void)({name:'host-a',status:'online',stale:false,snapshot:{agentSessions:projectSessions({status:'ok',sessions})}});
 return root('agent-sessions').children.filter(node=>node.className==='agent-session');
}
const collected=(row:object)=>parseSessionList(JSON.stringify({schema_version:'cli.agent-session.list.v1',ok:true,data:[{title:'Example task',repo_name:'example/project',status:'running',created_at:'2026-10-03T09:00:00Z',updated_at:'2026-10-03T09:30:00Z',last_terminal_activity_at:'2026-10-03T09:59:00Z',turn_state:{schema_version:'agent-session.turn-state.v1',phase:'working'},mode:'interactive',coordination_mode:'advisory',resumable:true,unread_message_count:0,...row}]})).sessions;
const text=(row:object,locale?:string)=>render(collected(row),locale)[0].text;

test('a Claude session read without an account broker shows its selected account and no state',()=>{
 const row={agent:'claude',claude_account:{state:'unsupported',selected_account:'account-a'}};
 for(const [locale,label] of [['en','Account account-a'],['zh-TW','帳號 account-a']]){
  const shown=text(row,locale);assert.ok(shown.includes(label),shown);assert.equal(shown.split('account-a').length,2,'one account value');assert.doesNotMatch(shown,/unknown|unsupported|無法確認/i);
 }
});
test('Codex and Claude follow the same account rule in every state, with a plain note only while the account is uncertain',()=>{
 const cases:[object,RegExp|undefined,string?,string?][]=[
  [{state:'bound',selected_account:'account-a',effective_account:'account-a'},/account-a/],
  [{state:'unsupported',selected_account:'account-a',effective_account:'account-a'},/account-a/],
  [{state:'unsupported'},undefined],
  [{state:'unbound'},undefined],
  [{state:'pending',selected_account:'account-b'},/account-b/,'switching','切換中'],
  [{state:'failed',selected_account:'account-b'},/account-b/,'switch failed','切換失敗'],
 ];
 for(const agent of ['codex','claude'])for(const [account,name,en,zh] of cases)for(const [locale,note] of [['en',en],['zh-TW',zh]] as const){
  const shown=text({agent,[agent+'_account']:account},locale),at=`${agent} ${JSON.stringify(account)} ${locale}: ${shown}`;
  if(name)assert.match(shown,name,at);else assert.doesNotMatch(shown,/account|帳號/i,at);
  assert.doesNotMatch(shown,/unknown|unsupported|unbound|\bbound\b|pending|無法確認/i,at);
  if(note)assert.ok(shown.includes(note),at);else assert.doesNotMatch(shown,/switch|切換/,at);
 }
});
test('an uncertain switch shows the selected account, not the earlier confirmed one',()=>{
 const shown=render([{agent:'codex',status:'running',phase:'idle',account:'account-a',selectedAccount:'account-b',accountState:'pending'}])[0].text;
 assert.match(shown,/account-b/);assert.doesNotMatch(shown,/account-a/);
});
test('an old collector that sends only the selected account still shows it',()=>{
 assert.match(render([{agent:'claude',status:'running',phase:'idle',selectedAccount:'account-a'}])[0].text,/Account account-a/);
});
test('agy sessions show their own mark with gradient ids unique per row, and never a Codex account',()=>{
 const row=collected({agent:'agy',codex_account:{state:'unsupported',selected_account:'account-a',effective_account:'account-a'}})[0];
 for(const key of ['account','selectedAccount','accountState'])assert.equal(key in row,false,key);
 const rows=render([row,row]),ids=rows.map(node=>{
  const mark=node.find('agent-mark')!;assert.equal(mark.attributes['aria-label'],'agy');assert.match(mark.className,/agent-agy/);assert.equal(mark.textContent,'');
  const id=mark.innerHTML.match(/<linearGradient id="([^"]+)"/)?.[1];assert.ok(id&&mark.innerHTML.includes(`fill="url(#${id})"`),'the mark uses its own gradient');return id;
 });
 assert.equal(new Set(ids).size,2);assert.doesNotMatch(rows[0].text,/account|unknown|unsupported/i);
});
test('a row keeps creation time and positive unread count but no internal values or repeated role',()=>{
 const row={agent:'codex',role:'worker',lineage:{depth:1}};
 assert.equal(collected(row)[0].lineageDepth,1,'the collected field stays');
 for(const locale of ['en','zh-TW']){
  const shown=text(row,locale);assert.ok(shown.includes(locale==='en'?'Created 1 h':'建立 1 小時前'),shown);
  assert.doesNotMatch(shown,/interactive|advisory|resumable|updated|unread|可續接|更新|未讀|More info|更多資訊|lineage|階層/i);assert.equal(shown.split('worker').length,2,'role shown once');
 }
 assert.match(text({...row,unread_message_count:2}),/Unread 2/);
});
