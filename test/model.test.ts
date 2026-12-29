import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {parseMeminfo,cpuBusy,classifyUnit,parseDisks,attentionFor,parseContainers,parseGpus,loopbackProbeUrl,journalPolicy} from '../src/model.ts';
import {collectSystemd,journal} from '../src/collector.ts';
import {projectSnapshot} from '../src/schema.ts';
test('available memory includes reclaimable cache and invalid snapshots are rejected',()=>{
 const m=parseMeminfo('MemTotal: 1000 kB\nMemAvailable: 700 kB\nSwapTotal: 100 kB\nSwapFree: 60 kB');assert.equal(m.used,300*1024);assert.equal(m.swapUsed,40*1024);assert.throws(()=>parseMeminfo('MemTotal: 1 kB\nMemAvailable: 2 kB'));
});
test('templates remain installed inventory without invalid show requests and aliases inherit canonical health',async()=>{
 const run=async(_bin:string,args:string[])=>{
  if(args.includes('list-unit-files'))return JSON.stringify([{unit_file:'worker@.service',state:'disabled'},{unit_file:'sshd.service',state:'alias'}]);
  if(args.includes('list-units'))return '[]';
  assert.ok(!args.includes('worker@.service'));assert.ok(args.some((a:string)=>a.includes('Names')));
  return 'Id=ssh.service\nNames=ssh.service sshd.service\nActiveState=active\nResult=success\n';
 };
 const rows=await collectSystemd('system',['sshd.service'],run);
 assert.equal(rows.find(r=>r.name==='sshd.service')!.health,'ok');
 assert.equal(rows.find(r=>r.name==='worker@.service')!.active,'inactive');
});
test('journal queries partition system and user scope explicitly',async()=>{
 for(const scope of ['system','user']){
  const rows=await journal(scope,async(_bin:string,args:string[])=>{assert.ok(args.includes('--'+scope));return JSON.stringify({_SYSTEMD_UNIT:'user@1000.service',_SYSTEMD_USER_UNIT:'example.service',__REALTIME_TIMESTAMP:'1000000'});});
  assert.equal(rows[0].scope,scope);assert.equal(rows[0].count,1);
 }
});
const journalRows=(lines:Record<string,string>[])=>async(_bin:string,args:string[])=>{journalArgs=args;return lines.map(line=>JSON.stringify({...line,__REALTIME_TIMESTAMP:'1000000'})).join('\n');};
let journalArgs:string[]=[];
test('a single benign-unit journal error raises no attention, the same unit off the allowlist does, and failed required services still do',async()=>{
 const line={_SYSTEMD_UNIT:'polkit.service',MESSAGE:'process exited'};
 const failed={name:'web.service',scope:'system',health:'error' as const,active:'inactive',result:'success'};
 const allowed=journalPolicy({benign:[{unit:'polkit.service'}]});
 const benign=await journal('system',journalRows([line]),allowed);
 assert.deepEqual(benign.map(r=>[r.unit,r.count,r.benign]),[['polkit.service',1,true]],'benign lines are still counted as information');
 assert.deepEqual(attentionFor({journalErrors:benign,services:[failed]},allowed).map(a=>[a.kind,a.title]),[['service','web.service']]);
 const plain=journalPolicy();
 assert.deepEqual(attentionFor({journalErrors:await journal('system',journalRows([line]),plain)},plain).map(a=>[a.kind,a.title]),[['journal','polkit.service']]);
 assert.ok(journalArgs.includes('--since=-60m'),'the default window stays one hour');assert.ok(!journalArgs.some(a=>a.includes('MESSAGE')),'messages are read only for message patterns');
});
test('journal attention needs the configured count within the window; benign rules match unit globs and message patterns locally',async()=>{
 const policy=journalPolicy({threshold:3,windowMinutes:30,benign:[{unit:'networkd-dispatcher.service',messageGlob:'Interface "*" not found.'},{unit:'session-*.scope'}]});
 const rows=await journal('system',journalRows([
  {_SYSTEMD_UNIT:'networkd-dispatcher.service',MESSAGE:'Interface "veth1a2b" not found.'},{_SYSTEMD_UNIT:'session-12.scope',MESSAGE:'transient'},
  {_SYSTEMD_UNIT:'networkd-dispatcher.service',MESSAGE:'unexpected failure'},
  ...Array.from({length:3},()=>({_SYSTEMD_UNIT:'noisy.service',MESSAGE:'boom'}))]),policy);
 assert.ok(journalArgs.includes('--since=-30m'));assert.ok(journalArgs.some(a=>a.includes('MESSAGE')));
 assert.equal(/veth|boom|transient|unexpected/.test(JSON.stringify(rows)),false,'message text never enters the snapshot');
 assert.deepEqual(rows.map(r=>[r.unit,r.count,r.benign??false]),[['networkd-dispatcher.service',1,true],['session-12.scope',1,true],['networkd-dispatcher.service',1,false],['noisy.service',3,false]]);
 assert.deepEqual(attentionFor({journalErrors:rows},policy).map(a=>[a.title,a.detail]),[['noisy.service','system · 3 errors in the last 30 min']]);
 assert.deepEqual(projectSnapshot(JSON.parse(JSON.stringify({schemaVersion:1,host:'h',collectedAt:'2026-01-01T00:00:00Z',hardware:{cpuCount:1,load:[]},journalErrors:rows}))).journalErrors.map(r=>r.benign??false),[true,true,false,false]);
 for(const bad of [{threshold:0},{windowMinutes:1441},{benign:[{unit:''}]},{benign:[{unit:'a.service',messageGlob:''}]},{benign:[{unit:'*'}]},{benign:[{unit:'**',messageGlob:'Interface "*" not found.'}]},{benign:[{unit:'a.service',messageGlob:'*'}]},{extra:1}])assert.throws(()=>journalPolicy(bad as any),/invalid-journal-config/);
});
test('documented Interface benign examples match the real journal message shape',()=>{
 // The real message quotes the interface name and ends with a period, e.g. Interface "veth1a2b" not found.
 const documented:string[]=[];
 const readme=fs.readFileSync(path.join(import.meta.dirname,'..','README.md'),'utf8');
 const example=readme.match(/```json\n([\s\S]*?)\n```/)?.[1];assert.ok(example,'README documents a journal example');
 for(const rule of (JSON.parse(example).journal.benign as {messageGlob?:string}[]))if(rule.messageGlob?.startsWith('Interface'))documented.push(rule.messageGlob);
 for(const m of fs.readFileSync(path.join(import.meta.dirname,'..','DEVELOPMENT.md'),'utf8').matchAll(/such as `(Interface [^`]*)`/g))documented.push(m[1]);
 assert.ok(documented.length>=2,'both README and DEVELOPMENT document an Interface example');
 for(const glob of documented){
  const policy=journalPolicy({benign:[{unit:'networkd-dispatcher.service',messageGlob:glob}]});
  assert.equal(policy.isBenign('networkd-dispatcher.service','Interface "veth1a2b" not found.'),true,`documented glob ${glob} must match a real-shaped veth message`);
  assert.equal(policy.isBenign('networkd-dispatcher.service','Interface "eth0" not found.'),glob.includes('"*"'),'documented glob ' + glob + ' must match any quoted name only when it uses "*" for the name');
 }
});
test('a journal with only ignored lines raises nothing; one other line from the same unit raises one card',async()=>{
 const policy=journalPolicy({benign:[{unit:'networkd-dispatcher.service',messageGlob:'Interface "*" not found.'}]});
 const ignored=['veth1','veth2'].map(name=>({_SYSTEMD_UNIT:'networkd-dispatcher.service',MESSAGE:`Interface "${name}" not found.`}));
 const raised=async(lines:Record<string,string>[])=>attentionFor({journalErrors:await journal('system',journalRows(lines),policy)},policy).map(a=>[a.kind,a.title,a.detail]);
 assert.deepEqual(await raised(ignored),[]);
 assert.deepEqual(await raised([...ignored,{_SYSTEMD_UNIT:'networkd-dispatcher.service',MESSAGE:'unexpected failure'}]),[['journal','networkd-dispatcher.service','system · 1 errors in the last hour']]);
});
test('journal thresholds fit the bounded sample, message rules are linear globs, and journal attention names its scope',async()=>{
 await journal('system',journalRows([]),journalPolicy());assert.equal(journalArgs[journalArgs.indexOf('-n')+1],'2000','each scope reads at most 2000 newest error rows');
 assert.equal(journalPolicy({threshold:2000}).threshold,2000);assert.throws(()=>journalPolicy({threshold:2001}),/invalid-journal-config/,'a threshold above the sample could never be reached');
 const glob=journalPolicy({benign:[{unit:'a.service',messageGlob:'Interface "*" not found.'},{unit:'b.service',messageGlob:'Failed (code *) [retry+1]?'},{unit:'c.service',messageGlob:'Failed to enqueue job for dev-disk-by\\x2duuid-*.device'},{unit:'d.service',messageGlob:'^Interface "veth[0-9]+" not found.$'}]});
 assert.equal(glob.isBenign('a.service','Interface "veth1" not found.'),true);assert.equal(glob.isBenign('a.service','Interface "veth1" not found. here'),false,'a rule matches the whole message');
 assert.equal(glob.isBenign('b.service','Failed (code 1) [retry+1]?'),true,'only * is special in messageGlob');
 assert.equal(glob.isBenign('c.service','Failed to enqueue job for dev-disk-by\\x2duuid-1234.device'),true,'backslashes are literal');
 assert.equal(glob.isBenign('d.service','^Interface "veth[0-9]+" not found.$'),true,'regular-expression characters are literal text');assert.equal(glob.isBenign('d.service','Interface "veth1" not found.'),false);
 assert.throws(()=>journalPolicy({benign:[{unit:'a.service',message:'Interface "veth[0-9]+" not found.'}]} as any),/invalid-journal-config/,'the key is messageGlob, so a rule written for another syntax fails visibly');
 assert.equal(journalPolicy({benign:[{unit:'dev-disk-by\\x2duuid-*.device'}]}).isBenign('dev-disk-by\\x2duuid-1.device',undefined),true,'unit names keep systemd escapes');
 const slow=journalPolicy({benign:[{unit:'a.service',messageGlob:'*a*a*a*a*a*a*a*a*a*a*a*a*b'}]}),started=performance.now();
 assert.equal(slow.isBenign('a.service','a'.repeat(200000)),false);assert.ok(performance.now()-started<1000,'a hostile rule cannot stall a refresh');
 assert.deepEqual(attentionFor({journalErrors:[{unit:'web.service',scope:'system',count:3},{unit:'web.service',scope:'user',count:1}]},journalPolicy({threshold:3})).map(a=>[a.title,a.detail]),[['web.service','system · 3 errors in the last hour']]);
});
test('CPU percentages use counter deltas and exclude idle and IO wait',()=>{assert.equal(cpuBusy([10,0,10,70,10,0,0,0],[20,0,20,140,20,0,0,0]),20);assert.equal(cpuBusy([1,1],[1,1]),null);});
test('successful dormant oneshots are idle; required stopped services and failed results are errors',()=>{
 assert.equal(classifyUnit({name:'backup.service',active:'inactive',type:'oneshot',result:'success'}),'idle');
 assert.equal(classifyUnit({name:'web.service',active:'inactive',result:'success'},['web.service']),'error');
 assert.equal(classifyUnit({name:'backup.service',active:'inactive',type:'oneshot',result:'exit-code'}),'error');
 assert.equal(classifyUnit({name:'optional.service',active:'inactive',result:'success'}),'inactive');
});
test('an exec-condition skip leaves a oneshot dormant without failing it, so the skip is idle',()=>{
 assert.equal(classifyUnit({name:'backup.service',type:'oneshot',active:'inactive',sub:'dead',result:'exec-condition'}),'idle');
});
test('a failed unit stays an error even when its result is exec-condition',()=>{
 assert.equal(classifyUnit({name:'backup.service',active:'failed',result:'exec-condition'}),'error');
});
test('attention combines independent probe and collection failures without hiding them behind running state',()=>{const a=attentionFor({collectionIssues:['user services unavailable'],services:[{scope:'user',name:'web.service',active:'active',health:'ok'}],probes:[{name:'web API',ok:false,status:500}],disks:[{mount:'/',percent:96}]});assert.deepEqual(a.map(e=>e.kind),['collection','disk','probe']);});
test('failed systemd-run job scopes of both naming forms are not host attention, real failures are',()=>{
 const a=attentionFor({failedUnits:[
  {scope:'user',name:'run-u123.scope'},{scope:'user',name:'run-p1916153-i35489079.scope'},
  {scope:'user',name:'web.service'},{scope:'system',name:'run-p42-i7.scope'},{scope:'system',name:'ssh.service'}]});
 assert.deepEqual(a.map(e=>`${e.detail}:${e.title}`),['user:web.service','system:run-p42-i7.scope','system:ssh.service']);
});
test('a user app scope that never started is not host attention; other results, scopes and services are',()=>{
 const a=attentionFor({failedUnits:[
  {scope:'user',name:'app-org.example.Browser-4242.scope',result:'resources'},
  {scope:'user',name:'app-org.example.Browser-4243.scope',result:'oom-kill'},{scope:'user',name:'app-org.example.Browser-4244.scope'},
  {scope:'user',name:'app-org.example.Browser.scope',result:'resources'},{scope:'system',name:'app-org.example.Browser-4245.scope',result:'resources'},
  {scope:'user',name:'app-org.example.Browser-4246.service',result:'resources'}]});
 assert.deepEqual(a.map(e=>`${e.detail}:${e.title}`),['user:app-org.example.Browser-4243.scope','user:app-org.example.Browser-4244.scope','user:app-org.example.Browser.scope','system:app-org.example.Browser-4245.scope','user:app-org.example.Browser-4246.service']);
});
test('installed inactive services remain visible and missing required units need attention',async()=>{
 const run=async(_bin:string,args:string[])=>args.includes('list-unit-files')?JSON.stringify([{unit_file:'idle.service',state:'disabled'}]):args.includes('list-units')?'[]':'Id=idle.service\nActiveState=inactive\nType=oneshot\nResult=success\n\nId=missing.service\nActiveState=inactive\nResult=success\n';
 const rows=await collectSystemd('user',['missing.service'],run);assert.equal(rows.find(u=>u.name==='idle.service')!.health,'idle');assert.equal(rows.find(u=>u.name==='missing.service')?.health,'error');
});
test('container health distinguishes healthy, unhealthy, and unverified running containers',()=>{
 const line=(name:string,state:string,status:string)=>JSON.stringify({name,image:'example/'+name+':1',state,status});
 const rows=parseContainers([line('web','running','Up 2 hours (healthy)'),line('db','running','Up 5 minutes (unhealthy)'),line('worker','running','Up 3 days'),line('job','exited','Exited (0) 1 hour ago'),''].join('\n'));
 assert.deepEqual(rows.map(c=>[c.name,c.state,c.health]),[['web','running','healthy'],['db','running','unhealthy'],['worker','running','not-configured'],['job','exited','not-configured']]);
 assert.equal(rows[0].image,'example/web:1');assert.deepEqual(parseContainers('\n'),[]);
});
test('GPU rows convert MiB to bytes and keep one entry per device',()=>{
 const gpus=parseGpus('NVIDIA GeForce RTX 4090, 37, 24564, 1024, 61\nNVIDIA A2, 0, 15356, 0, 40\n');
 assert.deepEqual(gpus[0],{name:'NVIDIA GeForce RTX 4090',busy:37,memoryTotal:24564*1024*1024,memoryUsed:1024*1024*1024,temperature:61});
 assert.equal(gpus.length,2);assert.equal(gpus[1].memoryUsed,0);
});
test('probes are admitted only as plain HTTP to a loopback host',()=>{
 for(const url of ['http://127.0.0.1:8080/healthz','http://localhost:3000/','http://[::1]:9000/ready'])assert.equal(loopbackProbeUrl(url).href,new URL(url).href);
 for(const url of ['https://127.0.0.1/healthz','http://127.0.0.2/','http://example.com/','http://localhost.example.com/','http://127.0.0.1@example.com/','http://10.0.0.5:8080/','file:///etc/passwd'])assert.throws(()=>loopbackProbeUrl(url),/probe-must-be-loopback/);
 assert.throws(()=>loopbackProbeUrl('not a url'));
});
test('systemd restart counters are collected so the server can detect restart loops',async()=>{
 const run=async(_bin:string,args:string[])=>{
  if(args.includes('list-unit-files'))return JSON.stringify([{unit_file:'serve.service',state:'enabled'},{unit_file:'old.service',state:'enabled'}]);
  if(args.includes('list-units'))return '[]';
  assert.ok(args.some((a:string)=>a.startsWith('--property=')&&a.split(',').includes('NRestarts')));
  return 'Id=serve.service\nActiveState=active\nResult=success\nNRestarts=4\n\nId=old.service\nActiveState=active\nResult=success\n';
 };
 const rows=await collectSystemd('user',[],run);
 assert.equal(rows.find(r=>r.name==='serve.service')!.restarts,4);assert.equal(rows.find(r=>r.name==='old.service')!.restarts,null,'systemd without NRestarts reports no counter');
 const projected=projectSnapshot({schemaVersion:1,host:'collector-a',collectedAt:'2026-10-01T02:02:00Z',hardware:{cpuCount:1,load:[0,0,0],uptime:1,kernel:'Linux'},services:rows,attention:[]});
 assert.equal(projected.services.find(s=>s.name==='serve.service')!.restarts,4);
});

const diskHeader='Filesystem Type 1B-blocks Used Avail Use% Inodes IUse% Mounted on\n';
test('disk inventory excludes other tmpfs mounts and preserves mounts containing spaces',()=>{
 const disks=parseDisks(diskHeader+'/dev/root ext4 1000 100 900 10% 100 20% /\ntmpfs tmpfs 100 1 99 1% 100 100% /run/user/1000\n/dev/data ext4 1000 900 100 90% 100 10% /some folder');
 assert.deepEqual(disks.map(d=>d.mount),['/','/some folder']);
});
test('inode exhaustion on tmpfs /tmp raises one error even at 4% byte use',()=>{
 const disks=parseDisks(diskHeader+'tmpfs tmpfs 100 4 96 4% 500 100% /tmp');
 assert.deepEqual(attentionFor({disks}),[{severity:'error',kind:'inode',title:'/tmp inodes',detail:'100% used'}]);
});

test('normal inode use and zero inode totals raise no attention',()=>{
 const disks=parseDisks(diskHeader+'tmpfs tmpfs 100 4 96 4% 500 84% /tmp\n/dev/root btrfs 100 4 96 4% 0 100% /');
 assert.deepEqual(disks.map(d=>d.inodePercent),[84,undefined]);
 assert.deepEqual(attentionFor({disks}),[]);
});

test('separate /tmp byte use and disk inode use share the warning and error thresholds',()=>{
 const disks=parseDisks(diskHeader+'tmpfs tmpfs 100 95 5 95% 100 85% /tmp\n/dev/root ext4 100 10 90 10% 100 95% /');
 assert.deepEqual(attentionFor({disks}).map(a=>[a.title,a.severity]),[
  ['/tmp','error'],['/tmp inodes','warning'],['/ inodes','error']
 ]);
});
