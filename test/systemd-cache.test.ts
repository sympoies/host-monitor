import {test} from 'node:test';
import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {collectFailedUnits,collectSystemd} from '../src/collector.ts';

interface Unit{active:string;sub:string;memory:number;loaded?:boolean;aliases?:string[]}
// A fake systemd that records which units each `show` asks for. Like systemctl, list-units reports only the primary
// name of loaded units, while list-unit-files and show also accept aliases.
function systemd(units:Record<string,Unit>){
 const shows:string[][]=[];
 const run=async(_bin:string,args:string[])=>{
  if(args.includes('list-unit-files'))return JSON.stringify(Object.entries(units).flatMap(([name,u])=>[name,...u.aliases??[]]).map(unit_file=>({unit_file,state:'enabled'})));
  if(args.includes('list-units'))return JSON.stringify(Object.entries(units).filter(([,u])=>u.loaded!==false).map(([unit,u])=>({unit,active:u.active,sub:u.sub})));
  const names=args.slice(args.indexOf('--')+1);shows.push(names);
  return names.map(name=>{const [id,u]=Object.entries(units).find(([key,u])=>key===name||u.aliases?.includes(name))!;return `Id=${id}\nNames=${[id,...u.aliases??[]].join(' ')}\nActiveState=${u.active}\nSubState=${u.sub}\nType=simple\nResult=success\nMemoryCurrent=${u.memory}`;}).join('\n\n');
 };
 return {run,shows};
}
const running=(memory=1):Unit=>({active:'active',sub:'running',memory});
async function runtimeDir(t:TestContext){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'host-monitor-cache-'));t.after(()=>fs.rm(dir,{recursive:true}));return dir;}

test('a refresh asks systemd only about required units, units whose state changed, and results older than ten minutes',async t=>{
 const dir=await runtimeDir(t);
 const units:Record<string,Unit>={'required.service':running(),'steady.service':running(),'aliased.service':{...running(),aliases:['alias.service']},'unloaded.service':{active:'inactive',sub:'dead',memory:1,loaded:false}};
 const {run,shows}=systemd(units);
 const refresh=async(now:number)=>{shows.length=0;const rows=await collectSystemd('system',['required.service'],run,{dir,now});return {asked:shows.flat().sort(),memory:Object.fromEntries(rows.map(r=>[r.name,r.memoryBytes])),active:Object.fromEntries(rows.map(r=>[r.name,r.active]))};};
 const every=['alias.service','aliased.service','required.service','steady.service','unloaded.service'];
 assert.deepEqual((await refresh(0)).asked,every);

 for(const unit of Object.values(units))unit.memory=2;
 const unchanged=await refresh(60_000);
 assert.deepEqual(unchanged.asked,['required.service']);
 assert.deepEqual(unchanged.memory,{'required.service':2,'steady.service':1,'aliased.service':1,'alias.service':1,'unloaded.service':1});

 Object.assign(units['steady.service'],{active:'failed',sub:'failed'});
 const changed=await refresh(120_000);
 assert.deepEqual(changed.asked,['required.service','steady.service']);
 assert.equal(changed.active['steady.service'],'failed');
 assert.equal(changed.memory['steady.service'],2);

 assert.deepEqual((await refresh(599_999)).asked,['required.service']);
 assert.deepEqual((await refresh(600_000)).asked,every.filter(name=>name!=='steady.service'));
});

test('a unit that changed between the list and the detail query is asked again',async t=>{
 const dir=await runtimeDir(t),units={'racy.service':running()},{run,shows}=systemd(units);
 // The first detail query sees the unit restarting although the list already said running.
 await collectSystemd('system',[],async(bin,args)=>{const text=await run(bin,args);return args.includes('show')?text.replace('SubState=running','SubState=auto-restart'):text;},{dir,now:0});
 const [row]=await collectSystemd('system',[],run,{dir,now:60_000});
 assert.equal(shows.length,2);assert.equal(row.sub,'running');
});

test('without a usable cache every refresh asks about every unit',async t=>{
 const dir=await runtimeDir(t),{run,shows}=systemd({'steady.service':running()});
 for(const target of [undefined,path.join(dir,'missing')])for(const now of [0,60_000])assert.equal((await collectSystemd('system',[],run,{dir:target,now}))[0].active,'active');
 assert.equal(shows.length,4);
 await collectSystemd('system',[],run,{dir,now:0});
 for(const file of await fs.readdir(dir))await fs.writeFile(path.join(dir,file),'{"steady');
 assert.equal((await collectSystemd('system',[],run,{dir,now:60_000}))[0].active,'active');
 assert.equal(shows.length,6);
});

test('failed units carry the result that systemctl show reports for them',async()=>{
 const units={'app-org.example.Browser-4242.scope':'resources','web.service':'exit-code'},calls:string[][]=[];
 const run=async(_bin:string,args:string[])=>{calls.push(args);return args.includes('list-units')?JSON.stringify(Object.keys(units).map(unit=>({unit,active:'failed',sub:'failed'}))):Object.entries(units).reverse().map(([id,result])=>`Id=${id}\nResult=${result}`).join('\n\n');};
 assert.deepEqual(await collectFailedUnits('user',run),Object.entries(units).map(([name,result])=>({scope:'user',name,active:'failed',sub:'failed',result})));
 assert.ok(calls.every(args=>args[0]==='--user'));assert.deepEqual(calls[1].slice(calls[1].indexOf('--')+1),Object.keys(units));
 let asked=0;assert.deepEqual(await collectFailedUnits('system',async()=>{asked++;return '[]';}),[]);assert.equal(asked,1,'no detail query without failed units');
});

test('each scope reads unit files once per ten minutes and immediately for a new loaded service',async t=>{
 const dir=await runtimeDir(t),reads:string[]=[];
 const units:Record<string,Unit>={'steady.service':running()};
 const fake=systemd(units);
 const run=async(bin:string,args:string[])=>{
  if(!args.includes('list-unit-files'))return fake.run(bin,args);
  reads.push(args.includes('--user')?'user':'system');
  return JSON.stringify(Object.keys(units).filter(name=>name!=='temporary.service').map(unit_file=>({unit_file,state:'enabled'})));
 };
 const refresh=(scope:string,now:number)=>collectSystemd(scope,[],run,{dir,now});
 for(const scope of ['system','user']){
  await refresh(scope,0);
  await refresh(scope,599_999);
  assert.deepEqual(reads.splice(0),[scope]);
  await refresh(scope,600_000);
  assert.deepEqual(reads.splice(0),[scope]);
  units['new.service']=running();
  assert.equal((await refresh(scope,610_000)).find(r=>r.name==='new.service')?.installed,'enabled');
  assert.deepEqual(reads.splice(0),[scope]);
  units['temporary.service']=running();
  await refresh(scope,620_000);
  await refresh(scope,630_000);
  assert.deepEqual(reads.splice(0),[scope]);
  delete units['temporary.service'];delete units['new.service'];
 }
});

test('failed unit file reads report an issue, preserve available services and retry next refresh',async t=>{
 const dir=await runtimeDir(t),collectionIssues:string[]=[];
 const fake=systemd({'live.service':running(),'required.service':{...running(),loaded:false},'idle.service':{active:'inactive',sub:'dead',memory:1,loaded:false}});
 let fail=true,reads=0;
 const run=async(bin:string,args:string[])=>{
  if(args.includes('list-unit-files')){reads++;if(fail)throw new Error('read failed');}
  return fake.run(bin,args);
 };
 const refresh=async(now:number)=>{
  collectionIssues.length=0;
  return (await collectSystemd('user',['required.service'],run,{dir,now,collectionIssues})).map(r=>r.name).sort();
 };
 assert.deepEqual(await refresh(0),['live.service','required.service']);
 assert.deepEqual(collectionIssues,['user unit files unavailable']);
 fail=false;
 const all=['idle.service','live.service','required.service'];
 assert.deepEqual(await refresh(1000),all);
 assert.deepEqual(collectionIssues,[]);
 fail=true;
 assert.deepEqual(await refresh(601_000),all);
 assert.deepEqual(collectionIssues,['user unit files unavailable']);
 fail=false;
 assert.deepEqual(await refresh(602_000),all);
 assert.equal(reads,4);
 assert.deepEqual(collectionIssues,[]);
});

test('failed early inventory reads retry even after the new service disappears',async t=>{
 const dir=await runtimeDir(t),collectionIssues:string[]=[];
 const units:Record<string,Unit>={'idle.service':{active:'inactive',sub:'dead',memory:1,loaded:false}};
 const fake=systemd(units);
 let reads=0,fail=false;
 const run=async(bin:string,args:string[])=>{
  if(args.includes('list-unit-files')){reads++;if(fail)throw new Error('read failed');}
  return fake.run(bin,args);
 };
 const refresh=async(now:number)=>{
  collectionIssues.length=0;
  return (await collectSystemd('system',[],run,{dir,now,collectionIssues})).map(r=>r.name);
 };
 await refresh(0);
 units['temporary.service']=running();
 fail=true;
 assert.deepEqual(await refresh(60_000),['idle.service','temporary.service']);
 assert.deepEqual(collectionIssues,['system unit files unavailable']);
 delete units['temporary.service'];
 assert.deepEqual(await refresh(120_000),['idle.service']);
 assert.equal(reads,3);
 assert.deepEqual(collectionIssues,['system unit files unavailable']);
 fail=false;
 await refresh(180_000);
 assert.equal(reads,4);
 assert.deepEqual(collectionIssues,[]);
 await refresh(240_000);
 assert.equal(reads,4);
});
