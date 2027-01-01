import {collectJobs,nativeJobState,validateJobConfig} from './jobs.ts';
import type {JobConfig} from './jobs.ts';
import {collectSessions} from './sessions.ts';
import type {SessionConfig} from './sessions.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {parseMeminfo,cpuBusy,parseDisks,parseProperties,classifyUnit,attentionFor,parseContainers,parseGpus,loopbackProbeUrl,parseLaunchdServices,parseLaunchdJob,classifyLaunchdJob,hostIdentityMatches,logTimestamp,launchdLabel,processName,journalPolicy,JOURNAL_SAMPLE} from './model.ts';
import type {Service,FailedUnit,JournalEntry,JournalConfig,JournalPolicy,Snapshot,LaunchdJob,LaunchdRow} from './model.ts';
export type Run=(bin:string,args:string[])=>Promise<string>;
export type Stream=(bin:string,args:string[],onLine:(line:string)=>void,options?:{timeout?:number;maxLines?:number})=>Promise<void>;
export interface HostConfig{jobs?:JobConfig;name:string;identity?:string;required?:{user?:string[];system?:string[]};probes?:{name:string;url:string}[];docker?:boolean;requiredContainers?:string[];nvidia?:boolean;agentSessions?:SessionConfig;journal?:JournalConfig}
type Scope='user'|'system';
interface LogTarget{label:string;scope:string;process:string}
const exec=promisify(execFile);
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function command(bin:string,args:string[]):Promise<string> {return (await exec(bin,args,{timeout:10000,maxBuffer:8*1024*1024,encoding:'utf8',env:{...process.env,LC_ALL:'C'}})).stdout;}
const cpu=async()=> (await fs.readFile('/proc/stat','utf8')).split('\n')[0].trim().split(/\s+/).slice(1,9).map(Number);
const unitName=(name:unknown,suffix='service'):name is string=>{
 if(typeof name!=='string'||!name.endsWith('.'+suffix))return false;
 return /^[a-zA-Z0-9_.:@-]+$/.test(name.slice(0,-suffix.length-1).replace(/\\x[0-9a-fA-F]{2}/g,'X'));
};
interface UnitFileRow{unit_file:string;state?:string}
interface UnitRow{unit:string;description?:string;active?:string;sub?:string}
// Each refresh runs in a new process. Keep the inventory and show results in the collecting user's private runtime directory.
interface CachedUnit{at:number;props:Record<string,string>}
interface Inventory{at:number;retry?:boolean;files:UnitFileRow[];unlisted:string[]}
interface UnitCache{inventory?:Inventory;details?:Record<string,CachedUnit>}
const INVENTORY_MS=600000;
async function readUnitCache(file:string):Promise<UnitCache> {try{return JSON.parse(await fs.readFile(file,'utf8'))??{};}catch{return {};}}
async function writeUnitCache(file:string,cache:UnitCache):Promise<void> {
 const next=file+'.'+process.pid;
 try{await fs.writeFile(next,JSON.stringify(cache),{mode:0o600});await fs.rename(next,file);}catch{await fs.rm(next,{force:true}).catch(()=>{});}
}
export async function collectSystemd(scope:string,required:string[]=[],run:Run=command,{dir,now=Date.now(),collectionIssues}:{dir?:string;now?:number;collectionIssues?:string[]}={}):Promise<Service[]> {
 const prefix=scope==='user'?['--user']:[];
 const loaded=JSON.parse(await run('systemctl',[...prefix,'list-units','--all','--type=service','--no-pager','--output=json'])) as UnitRow[];
 const file=dir&&path.join(dir,`host-monitor-${scope}-units.json`);
 const saved:UnitCache=file?await readUnitCache(file):{};
 const cache=new Map(Object.entries(saved.details??{}));
 const recent=(at:number)=>now>=at&&now-at<INVENTORY_MS;
 let inventory=saved.inventory;
 // A transient service may never have a unit file. Remember which names the last successful read already checked.
 const known=new Set(inventory?.files.map(r=>r.unit_file));
 for(const name of inventory?.unlisted??[])known.add(name);
 if(!inventory||inventory.retry||!recent(inventory.at)||loaded.some(r=>!known.has(r.unit))){
  try{
   const rows=JSON.parse(await run('systemctl',[...prefix,'list-unit-files','--type=service','--no-pager','--output=json'])) as UnitFileRow[];
   const files=rows.map(({unit_file,state})=>({unit_file,state}));
   const listed=new Set(files.map(r=>r.unit_file));
   inventory={at:now,files,unlisted:loaded.map(r=>r.unit).filter(name=>!listed.has(name))};
  }catch{
   if(inventory)inventory.retry=true;
   collectionIssues?.push(scope+' unit files unavailable');
  }
 }
 const files=new Map(inventory?.files.map(r=>[r.unit_file,r.state]));
 const names=[...new Set([...files.keys(),...loaded.map(r=>r.unit),...required])].filter(name=>unitName(name));
 const queryNames=names.filter(name=>!name.endsWith('@.service'));
 const byLoaded=new Map(loaded.map(p=>[p.unit,p]));
 // list-units names an alias only by its primary unit and omits units that are not loaded, which are inactive.
 const fresh=(name:string)=>{
  const c=cache.get(name);if(!c?.props||required.includes(name)||!recent(c.at))return false;
  const r=byLoaded.get(name)??byLoaded.get(c.props.Id);return c.props.ActiveState===(r?.active??'inactive')&&c.props.SubState===(r?.sub??'dead');
 };
 const byId=new Map<string,Record<string,string>>(),kept=new Map<string,CachedUnit>(),asked:string[]=[];
 for(const name of queryNames)if(fresh(name)){const c=cache.get(name)!;kept.set(name,c);byId.set(name,c.props);}else asked.push(name);
 const props=asked.length?parseProperties(await run('systemctl',[...prefix,'show','--no-pager','--property=Id,Names,Description,ActiveState,SubState,Type,Result,UnitFileState,ExecMainStatus,MemoryCurrent,ExecMainExitTimestamp,ActiveEnterTimestamp,Triggers,NRestarts','--',...asked])):[];
 for(const p of props)for(const name of [p.Id,...(p.Names||'').split(/\s+/)])if(name)byId.set(name,p);
 if(file){for(const name of asked){const p=byId.get(name);if(p)kept.set(name,{at:now,props:p});}await writeUnitCache(file,{inventory,details:Object.fromEntries(kept)});}
 return names.map(name=>{const p:Record<string,string|undefined>=byId.get(name)??(name.endsWith('@.service')?{ActiveState:'inactive',Type:'template'}:{}),r:Partial<UnitRow>=byLoaded.get(name)??{},state=files.get(name);
  const unit={name,scope,description:p.Description||r.description||name,installed:(required.includes(name)&&p.Id===name&&p.UnitFileState)||state||p.UnitFileState||'generated',active:p.ActiveState||r.active||'unknown',sub:p.SubState||r.sub||'',type:p.Type||'',result:p.Result||'',exitCode:p.ExecMainStatus?Number(p.ExecMainStatus):null,memoryBytes:/^\d+$/.test(p.MemoryCurrent||'')?Number(p.MemoryCurrent):null,lastExit:p.ExecMainExitTimestamp||null,lastStarted:p.ActiveEnterTimestamp||null,triggers:p.Triggers||'',restarts:/^\d+$/.test(p.NRestarts||'')?Number(p.NRestarts):null,required:required.includes(name)};
  return {...unit,health:classifyUnit(unit,required)};
 });
}
// Required mount units are queried separately because generated units are not services.
// Every configured unit is validated and passed as one argv item.
export async function collectSystemdMounts(scope:string,required:string[]=[],run:Run=command):Promise<Service[]> {
 const prefix=scope==='user'?['--user']:[];
 const names=[...new Set(required)].filter(name=>unitName(name,'mount'));
 if(!names.length)return [];
 const props=parseProperties(await run('systemctl',[...prefix,'show','--no-pager','--property=Id,Description,LoadState,ActiveState,SubState,Result,UnitFileState','--',...names]));
 const byId=new Map(props.filter(p=>p.Id).map(p=>[p.Id,p]));
 return names.map(name=>{const p:Record<string,string|undefined>=byId.get(name)??{};
  const unit={name,scope,description:p.Description||name,installed:p.LoadState==='not-found'?'missing':p.UnitFileState||'generated',active:p.ActiveState||'unknown',sub:p.SubState||'',type:'mount',result:p.Result||'',exitCode:null,memoryBytes:null,lastExit:null,lastStarted:null,triggers:'',required:true};
  const health=classifyUnit({...unit,active:unit.active==='refreshing'?'active':unit.active},required);
  return {...unit,health};
 });
}
export async function collectFailedUnits(scope:string,run:Run=command):Promise<FailedUnit[]> {
 const prefix=scope==='user'?['--user']:[];
 const rows=JSON.parse(await run('systemctl',[...prefix,'list-units','--failed','--no-pager','--output=json'])) as UnitRow[];
 if(!rows.length)return [];
 const results=new Map(parseProperties(await run('systemctl',[...prefix,'show','--no-pager','--property=Id,Result','--',...rows.map(r=>r.unit)])).map(p=>[p.Id,p.Result]));
 return rows.map(r=>({scope,name:r.unit,active:r.active,sub:r.sub,result:results.get(r.unit)}));
}
// MESSAGE is read only to match benign message patterns locally; it is never kept in the entries.
export async function journal(scope:string,run:Run=command,policy:JournalPolicy=journalPolicy()):Promise<JournalEntry[]> {
 const prefix=scope==='user'?['--user']:['--system'];
 const text=await run('journalctl',[...prefix,`--since=-${policy.windowMinutes}m`,'--priority=err','--no-pager','--output=json','--output-fields=_SYSTEMD_UNIT,_SYSTEMD_USER_UNIT,__REALTIME_TIMESTAMP,PRIORITY'+(policy.readsMessages?',MESSAGE':''),'-n',String(JOURNAL_SAMPLE)]);
 const groups=new Map<string,JournalEntry>();for(const line of text.trim().split('\n').filter(Boolean)){const row=JSON.parse(line);const unit:unknown=row._SYSTEMD_USER_UNIT||row._SYSTEMD_UNIT||'system';if(typeof unit!=='string')continue;const benign=policy.isBenign(unit,row.MESSAGE);const key=scope+':'+unit+':'+benign;const item=groups.get(key)||{unit,scope,count:0,lastAt:null,...(benign?{benign}:{})};item.count++;const time=Number(row.__REALTIME_TIMESTAMP)/1000;if(Number.isFinite(time))item.lastAt=new Date(time).toISOString();groups.set(key,item);}return [...groups.values()];
}
// Streams stdout line by line so a large log never has to fit in memory; a timeout or line cap fails the part.
export const streamLines:Stream=(bin,args,onLine,{timeout=20000,maxLines=500000}={})=>{
 return new Promise((resolve,reject)=>{
  const child=spawn(bin,args,{stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C'}});let rest='',lines=0,done=false;
  const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);if(error){child.kill('SIGKILL');reject(error);}else resolve();};
  const timer=setTimeout(()=>finish(new Error('command-timeout')),timeout);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(chunk:string)=>{if(done)return;rest+=chunk;let i;while(!done&&(i=rest.indexOf('\n'))>=0){const line=rest.slice(0,i);rest=rest.slice(i+1);if(++lines>maxLines)return finish(new Error('command-output-limit'));onLine(line);}if(rest.length>1048576)finish(new Error('command-output-limit'));});
  child.on('error',finish);child.on('close',code=>{if(!done&&rest)onLine(rest);finish(code===0?undefined:new Error('command-failed'));});
 });
};
// macOS: user agents live in the gui/<uid> domain (user/<uid> without a login session), daemons in the system domain.
// Both are readable without privileges. Detail is read only for required labels; the domain list covers the rest.
export async function collectLaunchd(scope:string,required:string[]=[],{uid=process.getuid?.(),run=command,scheduled=[]}:{uid?:number;run?:Run;scheduled?:string[]}={}):Promise<{services:Service[];logTargets:LogTarget[]}> {
 if(scope==='user'&&!Number.isInteger(uid))throw new Error('uid-unavailable');
 let domain=scope==='user'?'gui/'+uid:'system',text;
 try{text=await run('launchctl',['print',domain]);}catch(error){if(scope!=='user')throw error;domain='user/'+uid;text=await run('launchctl',['print',domain]);}
 const inventory=new Map<string,LaunchdRow>(parseLaunchdServices(text).map(r=>[r.label,r]));
 const wanted=[...new Set([...required,...scheduled])].filter(launchdLabel);
 const details=new Map<string,LaunchdJob|null>(await Promise.all(wanted.map(async(label):Promise<[string,LaunchdJob|null]>=>{try{return [label,parseLaunchdJob(await run('launchctl',['print',domain+'/'+label]))];}catch{return [label,null];}})));
 const services=[...new Set([...inventory.keys(),...wanted])].map((name):Service=>{
  const r=inventory.get(name),d=details.get(name),isRequired=required.includes(name);
  const job:LaunchdJob=d?{...d,installed:'loaded'}:r?{type:scope==='user'?'LaunchAgent':'LaunchDaemon',state:r.pid>0?'running':'not running',exitCode:r.status!==null&&r.status>=0?r.status:null,signal:r.status!==null&&r.status<0?-r.status:null,periodic:false,installed:'loaded'}:{type:'',state:'not loaded',exitCode:null,signal:null,periodic:false,installed:'missing'};
  const result=job.state==='running'?'':job.signal!=null?'signal':job.exitCode===0?'success':job.exitCode!=null?'exit-code':'';
  return {name,scope,manager:'launchd',description:name,installed:job.installed,active:job.state==='running'?'active':job.state==='spawn scheduled'?'activating':'inactive',sub:job.state,type:job.type,result,exitCode:job.exitCode,memoryBytes:null,lastExit:null,lastStarted:null,triggers:job.periodic?'interval':scheduled.includes(name)&&r&&!d?'unknown':'',required:isRequired,health:classifyLaunchdJob(job,isRequired)};
 });
 return {services,logTargets:required.filter(launchdLabel).flatMap(label=>{const process=details.get(label)?.process;return process?[{label,scope,process}]:[];})};
}
// Error counts for required jobs, attributed by process name (and uid for user agents). Message text is never read out.
// Benign rules match the job label and, locally, the event message, as for the systemd journal.
export async function launchdLogErrors(targets:LogTarget[],{uid=process.getuid?.(),stream=streamLines,policy=journalPolicy()}:{uid?:number;stream?:Stream;policy?:JournalPolicy}={}):Promise<JournalEntry[]> {
 const valid=targets.filter(t=>launchdLabel(t.label)&&processName(t.process));if(!valid.length)return [];
 const names=[...new Set(valid.map(t=>t.process))],byProcess=new Map(names.map(n=>[n,valid.filter(t=>t.process===n)]));
 const counts=new Map<number,JournalEntry>();
 await stream('/usr/bin/log',['show','--last',policy.windowMinutes+'m','--style','ndjson','--predicate',`messageType == error AND (${names.map(n=>`process == "${n}"`).join(' OR ')})`],line=>{
  let row;try{row=JSON.parse(line);}catch{return;}if(typeof row?.processImagePath!=='string')return;
  for(const t of byProcess.get(row.processImagePath.split('/').pop())??[]){if(t.scope==='user'&&row.userID!==uid)continue;const benign=policy.isBenign(t.label,row.eventMessage),key=valid.indexOf(t)*2+Number(benign);const item=counts.get(key)??{unit:t.label,scope:t.scope,process:t.process,count:0,lastAt:null,...(benign?{benign}:{})};counts.set(key,item);item.count++;const at=logTimestamp(row.timestamp);if(at&&(!item.lastAt||at>item.lastAt))item.lastAt=at;}
 });
 return [...counts].sort(([a],[b])=>a-b).map(([,item])=>item);
}
async function containers() {
 const text=await command('docker',['ps','-a','--format','{"name":{{json .Names}},"image":{{json .Image}},"state":{{json .State}},"status":{{json .Status}}}']);
 return parseContainers(text);
}
async function gpu() {
 const text=await command('nvidia-smi',['--query-gpu=name,utilization.gpu,memory.total,memory.used,temperature.gpu','--format=csv,noheader,nounits']);
 return parseGpus(text);
}
export async function collect(config:HostConfig,{platform=process.platform,hostname=os.hostname(),uid=process.getuid?.(),run=command,stream=streamLines}:{platform?:string;hostname?:string;uid?:number;run?:Run;stream?:Stream}={}):Promise<Snapshot> {
 if(!hostIdentityMatches(hostname,config))throw new Error('host-identity-mismatch');
 validateJobConfig(config.jobs);
 const journalRules=journalPolicy(config.journal);
 const darwin=platform==='darwin';
 // Resource metrics on macOS come from Beszel by design, so they are marked external rather than reported as failures.
 const result:Snapshot={schemaVersion:1,host:config.name,platform,resources:darwin?'external':'collected',collectedAt:new Date().toISOString(),hardware:{cpuCount:os.cpus().length,cpuModel:os.cpus()[0]?.model,load:os.loadavg(),uptime:os.uptime(),kernel:os.release()},collectionIssues:[],services:[],failedUnits:[],containers:[],journalErrors:[],probes:[],attention:[]};
 async function part<T>(name:string,fn:()=>Promise<T>,apply:(value:T)=>void){try{apply(await fn());}catch{result.collectionIssues.push(name+' unavailable');}}
 const probes=()=>(config.probes??[]).map(async probe=>{const u=loopbackProbeUrl(probe.url);try{const r=await fetch(u,{signal:AbortSignal.timeout(5000),redirect:'error'});result.probes.push({name:probe.name,ok:r.ok,status:r.status});await r.body?.cancel();}catch{result.probes.push({name:probe.name,ok:false,status:null});}});
 const sessions=collectSessions(config.agentSessions,run===command?undefined:async(bin,args)=>run(bin,args));
 const scopes:Scope[]=['system','user'];
 const requiredSystemMounts=(config.required?.system??[]).filter(name=>unitName(name,'mount'));
 await Promise.all(darwin?[
  (async()=>{const byScope:Partial<Record<Scope,LogTarget[]>>={};await Promise.all((['user','system'] as Scope[]).map(scope=>part(scope+' services',()=>collectLaunchd(scope,config.required?.[scope]??[],{uid,run,scheduled:scope==='user'?(config.jobs?.entries??[]).map(job=>job.label):[]}),v=>{result.services.push(...v.services);byScope[scope]=v.logTargets;})));
   await part('error log',()=>launchdLogErrors([...byScope.user??[],...byScope.system??[]],{uid,stream,policy:journalRules}),v=>result.journalErrors.push(...v));})(),
  ...(config.docker?[part('containers',containers,v=>result.containers=v)]:[]),
  ...probes(),
 ]:[
  part('CPU',async()=>{const a=await cpu();await delay(1000);return cpuBusy(a,await cpu());},value=>result.hardware.cpuBusy=value),
  part('memory',async()=>parseMeminfo(await fs.readFile('/proc/meminfo','utf8')),value=>result.memory=value),
  part('disks',async()=>parseDisks(await command('df',['-B1','--exclude-type=fuse.portal','--output=source,fstype,size,used,avail,pcent,itotal,ipcent,target'])),value=>result.disks=value),
  ...scopes.flatMap(scope=>[
   part(scope+' services',()=>collectSystemd(scope,config.required?.[scope]??[],command,{dir:process.env.XDG_RUNTIME_DIR,collectionIssues:result.collectionIssues}),v=>result.services.push(...v)),
   part(scope+' failed units',()=>collectFailedUnits(scope),v=>result.failedUnits.push(...v)),
   part(scope+' journal',()=>journal(scope,command,journalRules),v=>result.journalErrors.push(...v)),
  ]),
  ...(requiredSystemMounts.length?[part('system mounts',()=>collectSystemdMounts('system',requiredSystemMounts,run),v=>result.services.push(...v))]:[]),
  ...(config.docker?[part('containers',containers,v=>result.containers=v)]:[]),
  ...(config.nvidia?[part('GPU',gpu,v=>result.gpus=v)]:[]),
  ...probes(),
 ]);
 result.agentSessions=await sessions;
 result.jobs=await collectJobs(config.jobs,config.name,{native:(job,signal)=>nativeJobState(job,platform,result.services,run===command?async(bin,args)=>(await exec(bin,args,{timeout:2000,maxBuffer:16384,encoding:'utf8',signal})).stdout:run,!result.collectionIssues.includes('user services unavailable'))});
 for(const name of config.requiredContainers??[]){const c=result.containers.find(c=>c.name===name);if(!c)result.containers.push({name,image:'Configured service',state:'missing',status:'Container missing',health:'unhealthy'});else if(c.state!=='running')c.health='unhealthy';}
 result.services.sort((a,b)=>a.scope.localeCompare(b.scope)||a.name.localeCompare(b.name));result.attention=attentionFor(result,journalRules);return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(await fs.realpath(process.argv[1]).catch(()=>process.argv[1])).href){const at=process.argv.indexOf('--config');if(at<0)throw new Error('host config is required');const config=JSON.parse(await fs.readFile(process.argv[at+1],'utf8')) as HostConfig;try{console.log(JSON.stringify(await collect(config)));}catch(error){console.error(JSON.stringify({code:'collection-failed',reason:error instanceof Error&&['host-identity-mismatch','invalid-journal-config'].includes(error.message)?error.message:'configuration-or-runtime-unavailable'}));process.exitCode=1;}}
