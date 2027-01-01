// Handle only the reviewed structural changes which do not have a unique
// test-AST / owner match. Bind every entry to its file, role and location.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const {BASE,HEAD,OUT}=process.env;
const {summary,unmatched,added,remapped}=JSON.parse(readFileSync(join(OUT,'decision-review-hosted-1.json')));
assert.equal(summary.base,BASE);
assert.equal(summary.sha,HEAD);
assert.equal(remapped.length,390);
const old=new Set(unmatched),fresh=new Set(added);
const packaged='src/core/resources/builds/actor-system-cli/';
const control=packaged+'control_cmds/';
const previous=(path,owner,lines)=>take(old,path,owner,lines);
const current=(path,owner,lines)=>take(fresh,path,owner,lines);
function take(set,path,owner,lines){
  const sites=[...set].filter(r=>r.path===path&&r.owner===owner&&lines.includes(r.line));
  assert.deepEqual(sites.map(s=>s.line).sort((a,b)=>a-b),lines,[path,owner].join(' '));
  for(const s of sites)assert(set.delete(s));
  return sites;
}
const families=[];
function note(reason,from,to){
  families.push({reason,from,to});
  for(const s of to)assert(s.hits.every(n=>n>0)||s.owner==='redirectedWrite',`${s.path}:${s.line}`);
}
const stdout=current('src/operator/reserved-stdout.js','redirectedWrite',[18,19,20]);
const packageWrite=previous('src/cli/cmds/app_cmds/package.js','redirectedWrite',[183,185,186]);
const startWrite=previous('src/core/runtime/operator/durable-workflow-start-command.js','redirectedWrite',[122,123,124]);
for(const input of [packageWrite,startWrite])input.forEach((r,i)=>{
  assert.equal(r.digest,stdout[i].digest);
  assert.equal(r.kind,stdout[i].kind);
  assert.equal(r.hits.length,stdout[i].hits.length);
  r.hits.forEach((n,j)=>assert(!n||stdout[i].hits[j]>0));
});
note('Two byte-stream overload handlers now share the same three tests; keep every previously observed outcome.',[...packageWrite,...startWrite],stdout);
const resolver=previous('src/core/lib/esbuild.js','withEmbeddedAwsProvider',[215,246]);
const relocated=current('src/packaging/bundle/esbuild.js','withEmbeddedAwsProvider',[214,245]);
resolver.forEach((r,i)=>assert.equal(r.expression.replace('../runtime/aws-provider-module.js','../../host/aws-provider-module.js'),relocated[i].expression));
note('Provider loader moves to host. Both fallback and injected loader must run at both sites.',resolver,relocated);
const ledger='src/core/lib/db/tables/execution-ledger.js';
for(const [before,filter,write,action] of [[22983,164,1529,'put non-exact expected'],[22990,165,1536,'delete different observed']]){
  note(`Filter before the private guarded writer: ${action}.`,
    previous(ledger,'repairReadyWork',[before,before]),
    [...current('src/ledger/execution/ready-work.js','repairReadyWork',[filter]),
     ...current('src/ledger/execution/commit.js','commitReadyWorkRepair',[write])]);
}
note('Optional paging port: lazy failure and receiver-bound success.',[],
  current('src/ledger/execution-ledger.js','createExecutionLedger',[228]));
const observer='src/service/resident-schedule-observer.js';
note('Retain uninitialized and managed-drain paths; allow exact selected running source to defer only during ordinary QUIESCING.',
  previous('src/core/runtime/services/resident-schedule-observer.js','probeAuthority',[524,525]),
  [...current(observer,'probeAuthority',[550,551]),...current(observer,'canDeferForActivation',[497,498,501,506,507])]);
note('After a lost calendar write, propagate unrelated or open-admission errors. Prove activation, empty advance and calendar admission losses separately, leaving manual requests and postcommit callbacks outside the deferral.',[],
  [...current(observer,'probeAuthority',[568]),...current(observer,'deferLostObservation',[594,595,598]),
   ...current(observer,'activate',[645]),...current(observer,'evaluateSchedule',[831,922,923]),
   ...current(observer,'observeOnce',[1083])]);
const mount=(...lines)=>previous(packaged+'index.js','createProgram',lines);
const loader=(line)=>current('src/cli/packaged/index.js','createProgram',[line]);
const wrapper=(file,name,lines)=>previous(control+file+'.js','createPackaged'+name+'Command',lines);
note('Mount source coordinator directly with the required app-id option. Packaged coordinator preserves lazy embedded identity and stdin.',
  [...previous('src/cli/cmds/ops_cmds/coordinator.js','createSourceCoordinatorAuthorityCommand',[9,15,18,21,24,25]),
   ...mount(78,81,84,89,92),...wrapper('coordinator','CoordinatorAuthority',[21,24,27,30,33,34])],[]);
note('Supply historical output, service and deployment seams directly. Operator defaults consume undefined.',
  [...mount(69,72,202,205,208,213),...wrapper('service','SystemdUserService',[10])],[]);
note('Signal now receives the embedded identity resolver from createProgram. The private wrapper and its redundant constructor guard are gone.',
  [...mount(191,194,197),...wrapper('signal','DurableWorkflowSignal',[9,9,16,17,20])],[]);
note('One resident binding for status, doctor, run-now, worker and admission; inherited optional ports rather than conditional spreads.',
  [...mount(176,179,182,185,220,240),...wrapper('worker','DurableWorker',[10,12,13,14,17])],loader(104));
note('Activity loader still falls back to embedded execution. Forward ports directly.',
  [...mount(97,100,103,106),...wrapper('run','DurableRun',[11,13,14,15,18])],loader(119));
note('Submit loader still falls back to embedded execution. Forward ports directly.',
  [...mount(145,148,151,154),...wrapper('submit','DurableSubmit',[10,12,13,14,15])],loader(156));
note('Workflow resolution is run, then start, then embedded. Polling options belonged only to the private wrapper; operator retains the defaults.',
  [...mount(114,114,119,122,125,128,131,134,137,140,159,162,165,168,171),
   ...previous(packaged+'index.js','entrypoint',[286]),
   ...wrapper('foreground-run','DurableWorkflowRun',[10,12,13,16,17,20,23,26,29,32,35,38]),
   ...wrapper('start','DurableWorkflowStart',[10,12,13,16,17,20])],
  [...loader(109),...loader(138)]);
assert.deepEqual([...old],[]);
assert.deepEqual([...fresh],[]);
const report={base:BASE,head:HEAD,old:unmatched.length,new:added.length,remapped:remapped.length,families};
writeFileSync(join(OUT,'correspondence.json'),JSON.stringify(report,null,2)+'\n');
console.log('Reviewed structural correspondence',report.old,report.new,report.families.length);
assert.equal(summary.lost,0);
for(const key of ['lines','statements','functions','branches'])
  assert(summary.activeAfter.metrics[key].pct>=summary.activeBefore.metrics[key].pct,key);
