// Split-level coverage review. Istanbul totals alone can conceal opposite
// changes to two branches. Keep the old site and the exact new site together.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,globSync} from 'node:fs';
import {join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const {parse}=createRequire(resolve('package.json'))('@babel/parser');
const area=fileURLToPath(new URL('../',import.meta.url));
const read=f=>JSON.parse(readFileSync(f,'utf8'));
const env=label=>read(join(area,label,'env.json'));
const pins=read(join(area,'tools/runs.json'));
const [label,attempt]=process.argv.slice(2);
assert(['control','M','H'].includes(label));
const control=label==='control';
assert(!attempt||(!control&&/^[1-9]\d*$/.test(attempt)));
const before=env('F');
const after=control?before:env(label);
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:16<<20});
const mf=read(label==='H'?process.env.FINAL_MAP:'docs/plans/agent-reorg-map.json');
assert.equal(before.sha,pins.base);
assert.equal(mf.base,before.sha);
assert.equal(git('status','--porcelain'),'');
assert.equal(git('rev-parse','HEAD').trim(),control?pins.pre:after.sha);
const moves=new Map(mf.files.map(e=>[e.old,e.destinations]));
function inventory(label,attempt) {
  const linux=attempt!==undefined;
  const from=label==='F'?'F-serial':label;
  const root=linux?'/home/runner/work/wharfie/wharfie':label==='F'?resolve('../wharfie-cutover-baseline'):process.cwd();
  const paths=linux?globSync(join(area,label,`hosted-${attempt}`,'*full/coverage-final.json')):[join(area,from,'coverage/coverage-final.json')];
  assert.equal(paths.length,1);
  const result=new Map();
  for(const [path,data] of Object.entries(read(paths[0]))){
    assert.equal(data.path,path);
    const name=relative(root,path);
    assert.match(name,/^(?:src|quarantine)\/.*\.js$/);
    result.set(name,data);
    for(const [metric,index] of [['f','fnMap'],['s','statementMap'],['b','branchMap']]){
      assert.deepEqual(Object.keys(data[metric]),Object.keys(data[index]),name);
    }
    for(const [id,hits] of Object.entries(data.b)){
      assert.equal(hits.length,data.branchMap[id].locations.length);
      assert(hits.every(v=>Number.isInteger(v)&&v>=0));
    }
  }
  return result;
}
const cases=attempt?read(join(process.env.OUT,'cases.json')):undefined;
const left=inventory('F',cases?.baselineRun.attempt??(control?'1':undefined));
const right=control?structuredClone(left):inventory(label,label==='H'?cases?.run.attempt:attempt);
assert.equal(left.size,425);
const expected=control?[...left.keys()]:git('ls-files','src','quarantine').split('\n').filter(f=>f.endsWith('.js'));
assert.deepEqual([...right.keys()].sort(),expected.sort());
const changes=[],groups=[],unmatched=[],added=[];
const totals={s:0,f:0,b:0};
// Preserve the full untouched run. A second, isolated test must independently
// traverse *every* path in the contested manual-replay check. Require identical
// instrumented maps. Reject any loss outside this one diagnosed interleaving.
if(label==='M'&&attempt){
  const out=process.env.OUT;
  const receipt=read(join(out,'forced-case.json'));
  assert(receipt.success&&receipt.numPassedTests===1&&receipt.testResults.length===1);
  const passed=receipt.testResults[0].assertionResults.filter(r=>r.status==='passed');
  assert.deepEqual(passed.map(r=>r.fullName),['concurrent decisions two prepared manual starts with one key retain one request and run']);
  const name='src/ledger/execution-ledger.js';
  const raw=right.get(name),forced=read(join(out,'forced/coverage-final.json'))[raw.path];
  for(const prop of ['path','branchMap','statementMap','fnMap'])assert.deepEqual(raw[prop],forced[prop],prop);
  const ids=[['b','1293',1],['b','1295',0],['b','1296',1],...Array.from({length:8},(_,i)=>['b','1297',i]),
    ...['2762','2763','2764','2765'].map(id=>['s',id,0])];
  const hits=ids.map(([m,id,i])=>({site:site(name,raw,m,id),slot:i,full:[].concat(raw[m][id])[i],isolated:[].concat(forced[m][id])[i]}));
  assert(hits.every(r=>r.isolated>0&&r.site.line>=14032&&r.site.line<=14044));
  const untouched=[];
  for(const [src,l] of left){
    const r=right.get(moves.get(src)[0]);
    for(const m of ['b','s','f'])for(const id in l[m]){
      const was=[].concat(l[m][id]),now=[].concat(r[m][id]);
      was.forEach((n,i)=>{if(n&&!now[i])untouched.push({from:site(src,l,m,id),to:site(moves.get(src)[0],r,m,id),slot:i});});
    }
  }
  writeFileSync(join(out,'manual-race.json'),JSON.stringify({sha:after.sha,test:passed[0].fullName,hits,untouchedLost:untouched},null,2));
  console.log('Full run alone lost',untouched.length,'outcomes; separately observed',hits);
  for(const {to,slot} of untouched)assert(hits.some(h=>h.site.path===to.path&&h.site.metric===to.metric&&h.site.id===to.id&&h.slot===slot));
  // Exact maps let us add every counter by instrumentation index. No fuzzy
  // location matching or coalescing of expressions at the same source range.
  const merged=structuredClone(raw);
  for(const metric of ['s','f','b']){
    assert.deepEqual(Object.keys(raw[metric]),Object.keys(forced[metric]));
    for(const id in raw[metric]){
      const a=[].concat(raw[metric][id]),b=[].concat(forced[metric][id]);
      assert.equal(a.length,b.length);
      assert(b.every(n=>Number.isSafeInteger(n)&&n>=0));
      const sum=a.map((n,i)=>n+b[i]);
      merged[metric][id]=metric==='b'?sum:sum[0];
    }
  }
  right.set(name,merged);
}
function compare(a,b,x,y){
  assert.equal(x.length,y.length);
  for(let i=0;i<x.length;i++){
    totals[a.metric]++;
    if(Boolean(x[i])===Boolean(y[i]))continue;
    changes.push({from:a,to:b,slot:i,before:x[i],after:y[i]});
  }
}
function site(path,cov,metric,id){
  const row=metric==='b'?cov.branchMap[id]:metric==='f'?cov.fnMap[id]:cov.statementMap[id];
  return {path,metric,id,line:(row.loc??row).start.line,kind:row.type??row.name};
}
// M has an independent exact AST comparison. Coverage indexes are assigned
// in traversal order, so compare every statement, function and branch slot.
function exact(src,dst){
  const l=left.get(src),r=right.get(dst);
  for(const m of ['b','f','s']){
    assert.deepEqual(Object.keys(l[m]),Object.keys(r[m]),`${dst} ${m}`);
    for(const id in l[m]){
      const a=site(src,l,m,id),b=site(dst,r,m,id);
      assert.equal(a.kind,b.kind,`${dst}:${b.line}`);
      compare(a,b,[].concat(l[m][id]),[].concat(r[m][id]));
    }
  }
}
// At H index each decision by the full test AST and the named function
// enclosing it. Attribute repeated tests by ordinal only within a single
// owner with equal multiplicity. Never match by hit or by candidate totals.
const omit=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments']);
function index(sha,path,cov){
  const file=git('show',`${sha}:${path}`);
  const ast=parse(file,{sourceType:'module',plugins:['importAttributes'],attachComment:false}).program;
  const byRange=new Map();
  const range=l=>`${l.start.line}:${l.start.column}-${l.end.line}:${l.end.column}`;
  function visit(n,owner=''){
    if(!n?.type)return;
    if(n.type==='FunctionDeclaration'&&n.id)owner=n.id.name;
    if(n.type==='VariableDeclarator'&&['ArrowFunctionExpression','FunctionExpression'].includes(n.init?.type))owner=n.id.name??owner;
    const test=({IfStatement:n.test,ConditionalExpression:n.test,LogicalExpression:n,AssignmentPattern:n.right,SwitchStatement:n.discriminant})[n.type];
    if(test){
      const digest=createHash('sha256').update(JSON.stringify(test,(k,v)=>omit.has(k)?undefined:v)).digest('hex');
      byRange.set(range(n.loc),{owner,digest,expression:file.slice(test.start,test.end).slice(0,180)});
    }
    for(const [key,child] of Object.entries(n))if(!omit.has(key)){
      if(Array.isArray(child))for(const item of child)visit(item,owner);
      else if(child?.type)visit(child,owner);
    }
  }
  visit(ast);
  return Object.entries(cov.branchMap).map(([id,row])=>{
    const siteInfo=byRange.get(range(row.loc));
    assert(siteInfo,`${path}:${range(row.loc)} ${row.type}`);
    return {...site(path,cov,'b',id),...siteInfo,hits:cov.b[id]};
  });
}
// Independent correspondence from the frozen dispatch blocks. Match the exact
// test AST, branch kind, arity and ordinal within the destination function.
// Line ranges select a family on F only. No hit counts inform correspondence.
const folds=[
  [5953,5990,'applyWorkflowRetirement'],[5999,6210,'applyWorkflowCreation'],
  [6210,6324,'applyActivityRunCreation'],[6324,6413,'applySignalRejection'],
  [6413,6576,'applyTimerFire'],[6576,6758,'applySignalAcceptance'],
  [6758,6869,'applyWaitCancellation'],[6882,7955,'applyWorkflowActivity'],
  [7988,8153,'applySuccessorAuthorization'],[8153,8264,'verifyManualCancellation'],
  [8264,8366,'verifySuccessorStart'],[8366,8468,'verifySuccessorTerminal'],
  [8468,8513,'verifySuccessorInterruption'],[8513,8639,'verifySuccessorReconciliation'],
  [8639,8912,'verifyEffectTransition'],[8912,9034,'verifyEffectReconciliation'],
  [9034,9142,'verifyAttemptReconciliation'],[9142,9474,'verifyAttemptTransition'],
];
const commands=[
  [3542,3575,'createInspectCommand'],[3575,3629,'createRecoverCommand'],
  [3629,3714,'createRetireUnknownCommand'],[3714,3806,'createReconcileCommand'],
  [3806,3897,'createReconcileEffectCommand'],[3897,4005,'createRetryEffectCommand'],
  [4005,4100,'createCancelCommand']
];
function target(r){
  const {path,owner,line}=r;
  const range=rows=>rows.find(([a,b])=>line>=a&&line<b)?.[2]??owner;
  if(path.endsWith('/execution-ledger.js')){
    if(owner==='applyEvent')return range(folds);
    if(owner==='appendActivityAttemptLog'&&line===24191)return 'commitAttemptLog';
    if(owner==='repairReadyWork'&&[23004,23005].includes(line))return 'commitReadyWorkRepair';
    if(owner==='readRunRecords'&&line===9520)return 'createExecutionLedger';
    if(owner==='createExecutionLedger'&&line===11488)return 'bindCommit';
  }
  if(path.endsWith('/systemd-user-service-manager.js')){
    if(owner==='withLockedStatus'&&line>8083)return 'projectServiceStatus';
    if(owner==='assertPurgeRuntimeInactive')return 'readPurgeRuntime';
  }
  if(path.endsWith('/execution-ledger-operator.js')&&owner==='createExecutionLedgerOperatorCommands')return range(commands);
  if(path.endsWith('/coordinator-authority-command.js')&&line===612)return 'createCoordinatorAuthorityTakeoverReceipt';
  return owner;
}
const remapped=[];
function match(rows,candidates) {
  // First match retained owners, including the guards on the dispatcher.
  // Only unpaired decisions enter the reviewed extraction correspondence.
  const pending=new Set(rows),available=new Set(candidates);
  for(const split of label==='H'?[false,true]:[false]){
    const key=(r,prior)=>{
      const owner=prior&&split?target(r):r.owner;
      const file=split&&['quoteShellArgument','resolveOutput'].includes(owner)?(prior?moves.get(r.path)[0]:r.path):'';
      return JSON.stringify([file,r.kind,owner,r.digest,r.hits.length]);
    };
    const a=Map.groupBy(pending,r=>key(r,true)),b=Map.groupBy(available,r=>key(r,false));
    for(const [k,prev] of a){
      const next=b.get(k);
      if(next?.length!==prev.length||new Set(next.map(r=>r.path)).size!==1||new Set(prev.map(r=>r.path)).size!==1)continue;
      prev.forEach((r,i)=>{
        const to=next[i];
        assert(pending.delete(r)&&available.delete(to));
        if(split)remapped.push({from:r,to});
        compare(r,to,r.hits,to.hits);
      });
    }
  }
  unmatched.push(...pending);
  added.push(...available);
}
if(control){
  // Equal coverage totals, but swap the unavailable and serving outcomes.
  const path='src/core/runtime/local-store-host.js';
  const item=right.get(path);
  assert.equal(item.branchMap[42].loc.start.line,402);
  assert.equal(item.b[42][0],0);assert(item.b[42][1]>0);
  item.b[42].reverse();
}
const visitedOld=new Set(),visitedNew=new Set();
const tree=sha=>new Map(git('ls-tree','-r',sha).trimEnd().split('\n').map(line=>{
  const [meta,path]=line.split('\t');
  return [path,meta.split(' ')[2]];
}));
const sourceTree=tree(before.sha),candidateTree=tree(after.sha);
// Compare many-to-one merges as a unit. Include explicit transfers to
// existing files so the same candidate decision cannot be used twice.
const origins=new Map(),targets=new Map();
function connect(src,dest){
  assert(left.has(src)&&right.has(dest),`${src} → ${dest}`);
  if(!origins.has(dest))origins.set(dest,new Set());
  if(!targets.has(src))targets.set(src,new Set());
  origins.get(dest).add(src);targets.get(src).add(dest);
}
if(label==='H'){
  for(const src of left.keys())for(const dest of moves.get(src))connect(src,dest);
  for(const {old,destination} of mf.symbolMoves){
    if(left.has(old)&&right.has(destination))connect(old,destination);
  }
}
for(const [src,cov] of left){
  if(visitedOld.has(src))continue;
  const related=new Set([src]);
  const outputs=new Set();
  if(label==='H')for(const member of related){
    for(const dest of targets.get(member)){
      outputs.add(dest);
      for(const origin of origins.get(dest))related.add(origin);
    }
  }
  const destinations=control?[src]:label==='M'?moves.get(src):[...outputs].sort();
  assert(destinations?.length);
  for(const path of related){assert(!visitedOld.has(path));visitedOld.add(path)}
  for(const path of destinations){assert(!visitedNew.has(path));visitedNew.add(path)}
  if(label!=='H')exact(src,destinations[0]);
  if(label==='M')continue;
  // Only parse changed modules. Include unchanged all-zero modules in the
  // inventory and count, but don't treat them as covered decisions.
  const same=related.size===1&&destinations.length===1&&sourceTree.get(src)===candidateTree.get(destinations[0]);
  if(!control&&same){exact(src,destinations[0]);continue;}
  if(control&&!/\/(?:execution-ledger|systemd-user-service-manager|execution-ledger-operator|local-store-host)\.js$/.test(src))continue;
  const prev=[...related].flatMap(f=>index(before.sha,f,left.get(f))),next=[];
  for(const path of destinations){
    next.push(...index(after.sha,path,right.get(path)));
  }
  const count=changes.length,unpaired=unmatched.length,extra=added.length;
  match(prev,next);
  groups.push({src,inputs:[...related],destinations,before:prev.length,after:next.length,changes:changes.length-count,unpaired:unmatched.length-unpaired,extra:added.length-extra});
}
if(label==='H'){
  const fresh=[...right.keys()].filter(k=>!visitedNew.has(k));
  assert(fresh.every(f=>mf.additions.includes(f)));
  for(const f of fresh)added.push(...index(after.sha,f,right.get(f)));
  const count=rows=>rows.reduce((n,r)=>n+r.hits.length,0);
  const slots=files=>[...files.values()].reduce((n,f)=>n+Object.values(f.b).flat().length,0);
  assert.equal(totals.b+count(unmatched),slots(left));
  assert.equal(totals.b+count(added),slots(right));
}
const lost=changes.filter(c=>c.before>0);
function active(input,old) {
  const istanbul=createRequire(resolve('package.json'))('istanbul-lib-coverage');
  const map=istanbul.createCoverageMap();
  for (const [name,coverage] of input){
    const path=old?moves.get(name)[0]:name;
    if(!path.startsWith('quarantine/'))map.addFileCoverage(coverage);
  }
  return {files:map.files().length,metrics:map.getCoverageSummary().toJSON()};
}
const summary={base:before.sha,sha:after.sha,files:right.size,totals,changes:changes.length,lost:lost.length,unmatched:unmatched.length,added:added.length,activeBefore:active(left,true),activeAfter:active(right,false)};
console.log(summary);
if(control){
  assert.equal(unmatched.length+added.length,0);
  assert.equal(changes.length,4);
  assert.equal(lost.length,2);
  assert(changes.every(c=>c.from.line===402));
  console.log('Detected the equal-total branch swap in both comparison modes.');
}else{
  writeFileSync(join(area,label,`decision-review${attempt?'-hosted-'+attempt:''}.json`),JSON.stringify({summary,groups,changes,unmatched,added,remapped},null,2)+'\n');
  if(lost.length)console.log('Review lost decisions',lost.slice(0,4));
  if(label==='M')assert.equal(lost.length,0);
}
