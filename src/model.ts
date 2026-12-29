import type {RouterInfo} from './router.ts';
import {jobAttention} from './jobs.ts';
import type {JobInventory} from './jobs.ts';
import type {SessionInventory} from './sessions.ts';
export type Health='ok'|'error'|'idle'|'inactive'|'transition'|'unknown';
export interface MemInfo{total:number;available:number;used:number;swapTotal:number;swapUsed:number}
export interface Disk{source:string;type:string;total:number;used:number;available:number;percent:number;inodePercent?:number;mount:string}
/** `waived` marks a normally required process that the host's configuration does not require; it is then never `required`. */
export interface Service{name:string;scope:string;health:Health;manager?:string;description?:string;installed?:string;active?:string;sub?:string;type?:string;result?:string;exitCode?:number|null;memoryBytes?:number|null;lastExit?:string|null;lastStarted?:string|null;triggers?:string;restarts?:number|null;required?:boolean;waived?:boolean}
export interface FailedUnit{scope:string;name:string;active?:string;sub?:string;result?:string}
export interface Container{name:string;image:string;state:string;status:string;health:string}
/** `benign` entries count lines matched by the host's benign-unit allowlist; they are information, never attention. */
export interface JournalEntry{unit:string;scope:string;process?:string;count:number;lastAt:string|null;benign?:boolean}
export interface Probe{name:string;ok:boolean;status:number|null}
export interface Gpu{name:string;busy:number;memoryTotal:number;memoryUsed:number;temperature:number}
export interface Attention{severity:string;kind:string;title:string;detail?:string}
export interface Hardware{cpuCount:number;cpuModel?:string;cpuBusy?:number|null;load:number[];uptime:number;kernel:string}
export interface AndroidBattery{level:number;health:string;temperature:number;status:string;power:string}
export interface AndroidSensor{name:string;temperature:number}
/** Device state read over adb (fleet-infra decision 0003). `protection` is Samsung battery protection; null when the device has none. */
export interface AndroidInfo{model?:string;release?:string;battery?:AndroidBattery;protection?:boolean|null;thermal?:{status:number;sensors:AndroidSensor[]}}
export interface Snapshot{schemaVersion:number;notices?:Attention[];host:string;collectedAt:string;platform?:string;resources?:'collected'|'external';agentless?:boolean;router?:RouterInfo;jobs?:JobInventory;agentSessions?:SessionInventory;hardware:Hardware;memory?:MemInfo;disks?:Disk[];services:Service[];failedUnits:FailedUnit[];containers:Container[];journalErrors:JournalEntry[];collectionIssues:string[];probes:Probe[];gpus?:Gpu[];android?:AndroidInfo;attention:Attention[]}
/** The fields attentionFor reads; tests pass partial snapshots. */
export interface AttentionInput{jobs?:JobInventory;collectionIssues?:string[];services?:Pick<Service,'name'|'scope'|'health'|'active'|'result'|'sub'>[];failedUnits?:FailedUnit[];containers?:Pick<Container,'name'|'health'|'state'>[];disks?:Pick<Disk,'mount'|'percent'|'inodePercent'>[];memory?:Pick<MemInfo,'available'|'total'>;probes?:Pick<Probe,'name'|'ok'|'status'>[];journalErrors?:Pick<JournalEntry,'unit'|'scope'|'count'|'benign'>[]}
export interface UnitState{name:string;active?:string;sub?:string;result?:string;type?:string}
export function parseMeminfo(text:string):MemInfo {
  const values:Record<string,number> = Object.fromEntries(text.trim().split('\n').map(line => {
    const [key, value] = line.split(':'); return [key, Number.parseInt(value, 10) * 1024];
  }));
  const total = values.MemTotal, available = values.MemAvailable;
  if (!(total > 0 && available >= 0 && available <= total)) throw new Error('invalid-memory-snapshot');
  return { total, available, used: total - available, swapTotal: values.SwapTotal, swapUsed: values.SwapTotal - values.SwapFree };
}
export function cpuBusy(a:number[], b:number[]):number|null {
  const delta = b.map((v, i) => v - a[i]); const total = delta.reduce((a,b) => a+b,0);
  if (delta.some(v=>v<0) || total <= 0) return null;
  return Math.round((1 - (delta[3]+delta[4])/total)*1000)/10;
}
export function parseProperties(text:string):Record<string,string>[] {
  return text.trim().split(/\n\s*\n/).filter(Boolean).map(block => Object.fromEntries(block.split('\n').filter(line=>line.includes('=')).map(line=>{const i=line.indexOf('='); return [line.slice(0,i),line.slice(i+1)];})));
}
export function classifyUnit(unit:UnitState, required:string[] = []):Health {
  // systemd.service(5): ExecCondition= exiting 1-254 skips the run (Result=exec-condition) without failing the unit,
  // like a successful dormant oneshot; exit 255 or abnormal termination fails it, which the active check still catches.
  const dormant = unit.result === 'success' || unit.result === 'exec-condition';
  if (unit.active === 'failed' || unit.result && !dormant) return 'error';
  if (required.includes(unit.name) && unit.active !== 'active' && unit.active !== 'activating') return 'error';
  if (unit.active === 'active') return 'ok';
  if (unit.active === 'activating' || unit.active === 'deactivating') return 'transition';
  if (unit.type === 'oneshot' && dormant) return 'idle';
  return 'inactive';
}
export function parseDisks(text:string):Disk[] {
  return text.trim().split('\n').slice(1).map(line=>{
    const [source,type,size,used,available,percent,inodes,inodeUse,...mount] = line.trim().split(/\s+/);
    const inodePercent=Number(inodeUse.replace('%',''));
    return {source,type,total:Number(size),used:Number(used),available:Number(available),percent:Number(percent.replace('%','')),mount:mount.join(' '),
      inodePercent:Number(inodes)>0 && Number.isFinite(inodePercent) ? inodePercent : undefined};
  }).filter(d=>d.total>0 && (d.mount==='/tmp' || d.type!=='tmpfs') && !['devtmpfs','overlay','squashfs','efivarfs'].includes(d.type));
}
// Failed user scopes that say nothing about host service health; they are kept in the event history only.
// systemd-run scopes (run-u<id>.scope and run-p<pid>-i<id>.scope) are individual jobs. A desktop app scope
// (app-<name>-<pid>.scope) with the result `resources` never started: its process was gone before systemd could move it.
export const isHistoryOnly=(unit:Pick<FailedUnit,'scope'|'name'|'result'>)=>unit.scope==='user'&&(/^run-(?:u\d+|p\d+-i\d+)\.scope$/.test(unit.name)||unit.result==='resources'&&/^app-.+-\d+\.scope$/.test(unit.name));
/** History items of the failed units that attentionFor leaves out. */
export const historyOnlyUnits=(units:FailedUnit[]):Attention[]=>units.filter(isHistoryOnly).map(u=>({severity:'error',kind:'unit',title:u.name,detail:u.scope+(u.result?' · '+u.result:'')}));
/** Error rows journalctl returns per scope (newest first); a threshold above it could never be reached. */
export const JOURNAL_SAMPLE=2000;
/** Host `journal` config: `threshold` errors (default 1) within `windowMinutes` (default 60) raise attention; `benign` units never do. */
export interface JournalConfig{threshold?:number;windowMinutes?:number;benign?:{unit:string;messageGlob?:string}[]}
export interface JournalPolicy{threshold:number;windowMinutes:number;readsMessages:boolean;isBenign(unit:string,message:unknown):boolean}
export function journalPolicy(config:JournalConfig={}):JournalPolicy {
  const bad=()=>new Error('invalid-journal-config'),int=(v:unknown,fallback:number,max:number)=>{if(v===undefined)return fallback;if(!Number.isInteger(v)||(v as number)<1||(v as number)>max)throw bad();return v as number;};
  if(!config||typeof config!=='object'||Object.keys(config).some(k=>!['threshold','windowMinutes','benign'].includes(k))||config.benign!==undefined&&!Array.isArray(config.benign))throw bad();
  // Unit and message rules are whole-string globs in which only `*` is special; matching is a linear scan, so no rule can stall a refresh.
  // A pattern needs a character other than `*`: one that matches everything would hide errors nobody reviewed.
  const pattern=(v:unknown)=>typeof v==='string'&&/[^*]/.test(v)&&v.length<=256;
  const rules=(config.benign??[]).map(rule=>{
    if(!rule||!pattern(rule.unit)||Object.keys(rule).some(k=>!['unit','messageGlob'].includes(k))||rule.messageGlob!==undefined&&!pattern(rule.messageGlob))throw bad();
    return {unit:globMatcher(rule.unit),message:rule.messageGlob===undefined?undefined:globMatcher(rule.messageGlob)};
  });
  return {threshold:int(config.threshold,1,JOURNAL_SAMPLE),windowMinutes:int(config.windowMinutes,60,1440),readsMessages:rules.some(r=>r.message),
    isBenign:(unit,message)=>rules.some(r=>r.unit(unit)&&(!r.message||typeof message==='string'&&r.message(message)))};
}
/** Matches a whole string against a pattern in which `*` matches any characters: anchored ends, then each middle part leftmost. */
export function globMatcher(pattern:string):(text:string)=>boolean {
  const parts=pattern.split('*'),first=parts[0],last=parts[parts.length-1],middle=parts.slice(1,-1);
  if(parts.length===1)return text=>text===pattern;
  return text=>{
    if(text.length<first.length+last.length||!text.startsWith(first)||!text.endsWith(last))return false;
    let at=first.length;const end=text.length-last.length;
    for(const part of middle){const i=text.indexOf(part,at);if(i<0||i+part.length>end)return false;at=i+part.length;}
    return true;
  };
}
export function attentionFor(snapshot:AttentionInput,journal:Pick<JournalPolicy,'threshold'|'windowMinutes'>=journalPolicy()):Attention[] {
  const events:Attention[] = [];
  for (const issue of snapshot.collectionIssues ?? []) events.push({severity:'warning',kind:'collection',title:issue});
  for (const unit of snapshot.services ?? []) if (unit.health==='error') events.push({severity:'error',kind:'service',title:unit.name,detail:`${unit.scope} · ${unit.active} · ${unit.result || unit.sub}`});
  for (const unit of snapshot.failedUnits ?? []) if (!isHistoryOnly(unit)&&!(snapshot.services??[]).some(s=>s.scope===unit.scope&&s.name===unit.name&&s.health==='error')) events.push({severity:'error',kind:'unit',title:unit.name,detail:unit.scope});
  for (const c of snapshot.containers??[]) if(c.health==='unhealthy'||c.state==='restarting'||c.state==='dead') events.push({severity:'error',kind:'container',title:c.name,detail:c.state==='running'?c.health:c.state});
  function diskUsage(kind:'disk'|'inode',title:string,percent:number) {
    if(percent>=85) events.push({severity:percent>=95?'error':'warning',kind,title,detail:`${percent}% used`});
  }
  for (const d of snapshot.disks ?? []) {
    diskUsage('disk',d.mount,d.percent);
    if(d.inodePercent!==undefined) diskUsage('inode',`${d.mount} inodes`,d.inodePercent);
  }
  if(snapshot.memory && snapshot.memory.available/snapshot.memory.total < .1) events.push({severity:'warning',kind:'memory',title:'Memory available below 10%'});
  for(const probe of snapshot.probes??[]) if(!probe.ok) events.push({severity:'error',kind:'probe',title:probe.name,detail:probe.status?`HTTP ${probe.status}`:'Endpoint unavailable'});
  for(const entry of snapshot.journalErrors??[]) if(!entry.benign&&entry.count>=journal.threshold) events.push({severity:'warning',kind:'journal',title:entry.unit,detail:`${entry.scope} · ${entry.count} errors in the last ${journal.windowMinutes===60?'hour':journal.windowMinutes+' min'}`});
  events.push(...jobAttention(snapshot.jobs));
  return events;
}
export function parseContainers(text:string):Container[] {
  return text.trim().split('\n').filter(Boolean).map(line=>{const c=JSON.parse(line) as Omit<Container,'health'>;return {...c,health:c.status.includes('(unhealthy)')?'unhealthy':c.status.includes('(healthy)')?'healthy':'not-configured'};});
}
export function parseGpus(text:string):Gpu[] {
  return text.trim().split('\n').filter(Boolean).map(line=>{const [name,busy,total,used,temp]=line.split(',').map(v=>v.trim());return {name,busy:Number(busy),memoryTotal:Number(total)*1024*1024,memoryUsed:Number(used)*1024*1024,temperature:Number(temp)};});
}
export function loopbackProbeUrl(value:string):URL {
  const u=new URL(value);if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.protocol!=='http:')throw new Error('probe-must-be-loopback');return u;
}
// launchd (macOS). Only allowlisted top-level fields are read; environment, arguments and paths never leave these parsers.
export const launchdLabel=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.:@+-]{1,255}$/.test(v);
export const processName=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9 ._+-]{1,64}$/.test(v);
export interface LaunchdRow{label:string;pid:number;status:number|null;exitReason:boolean}
export interface LaunchdJob{type:string;state:string;process?:string|null;pid?:number|null;runs?:number|null;exitCode:number|null;signal:number|null;periodic:boolean;installed?:string}
export function parseLaunchdServices(text:string):LaunchdRow[] {
  const rows:LaunchdRow[]=[];let inside=false;
  for(const line of text.split('\n')){
    if(line==='\tservices = {'){inside=true;continue;}
    if(!inside)continue;
    if(line.startsWith('\t}'))break;
    const m=/^\s+(\d+)\s+(-|\(pe\)|-?\d+)\s+(\S+)\s*$/.exec(line);
    if(m&&launchdLabel(m[3]))rows.push({label:m[3],pid:Number(m[1]),status:/^-?\d+$/.test(m[2])?Number(m[2]):null,exitReason:m[2]==='(pe)'});
  }
  return rows;
}
export function parseLaunchdJob(text:string):LaunchdJob {
  const fields:Record<string,string>={};let periodic=false;
  for(const line of text.split('\n')){const m=/^\t([a-z][a-z ]*) = (.*)$/.exec(line);if(m&&!(m[1] in fields))fields[m[1]]=m[2];if(line.includes('com.apple.launchd.calendarinterval'))periodic=true;}
  const int=(v:string|undefined)=>/^-?\d+/.test(v??'')?Number.parseInt(v as string,10):null;
  const base=(fields.program??'').split('/').pop();
  return {type:['LaunchAgent','LaunchDaemon'].includes(fields.type)?fields.type:'',state:/^[a-z ]{1,32}$/.test(fields.state??'')?fields.state:'unknown',process:processName(base)?base:null,pid:int(fields.pid),runs:int(fields.runs),exitCode:int(fields['last exit code']),signal:int((fields['last terminating signal']??'').split(': ').pop()),periodic:periodic||'run interval' in fields};
}
// Mirrors classifyUnit: a required job that stops or exits unsuccessfully needs attention; other jobs never do,
// because launchd routinely stops idle agents with signals and non-zero statuses.
export function classifyLaunchdJob(job:Pick<LaunchdJob,'state'|'exitCode'|'signal'|'periodic'|'installed'>, required=false):Health {
  if(job.state==='running')return 'ok';
  const failed=job.signal!=null||job.exitCode!=null&&job.exitCode!==0;
  if(required&&(job.installed==='missing'||failed))return 'error';
  if(job.state==='spawn scheduled')return 'transition';
  if(required)return job.periodic?'idle':'error';
  return job.exitCode===0?'idle':'inactive';
}
// Hosts are compared by short name: macOS reports `name.local`, and a laptop's hostname may differ from its inventory name.
export function hostIdentityMatches(hostname:string|undefined, config:{name:string;identity?:string}):boolean {
  const short=(v:unknown)=>String(v??'').replace(/\.local$/i,'').toLowerCase();
  return !!hostname&&short(hostname)===short(config.identity??config.name);
}
export function logTimestamp(value:unknown):string|null {
  const m=/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d+)?([+-]\d\d)(\d\d)$/.exec(typeof value==='string'?value:'');if(!m)return null;
  const time=Date.parse(`${m[1]}T${m[2]}${(m[3]??'').slice(0,4)}${m[4]}:${m[5]}`);return Number.isFinite(time)?new Date(time).toISOString():null;
}
