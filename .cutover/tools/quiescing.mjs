// Reproduce a managed source's response to admission closure independently of
// systemd, the inspector, SIGKILL or any run. Use real processes and LMDB.
import assert from 'node:assert/strict';
import {fork,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const label=process.env.OBSERVER_CONTROL??'F';
const pins=JSON.parse(readFileSync(new URL('./runs.json',import.meta.url)));
const moved=['M','P','H'].includes(label);
const proposal=['R','P','H'].includes(label);
const base=moved?JSON.parse(readFileSync(new URL(`../${label}/env.json`,import.meta.url))).sha:
  ({F:pins.base,R:pins.observerRepair})[label];
assert.equal(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),base);
assert.equal(execFileSync('git',['status','--porcelain'],{encoding:'utf8'}),'');
const moves=moved?JSON.parse(readFileSync(label==='H'?process.env.FINAL_MAP:'docs/plans/agent-reorg-map.json')).files:[];
// P splits deterministic identity helpers off the two store modules. Exercise
// the same store exports as F, and check the specific splits before opening.
const stores=new Map([
  ['lib/db/tables/ledger-service-lifecycle',['src/ledger/ledger-service-lifecycle.js','src/ledger/records/service-identity.js']],
  ['lib/db/tables/local-application-activation',['src/ledger/local-application-activation.js','src/ledger/records/activation-identity.js']],
]);
const core=file=>{
  const old=`src/core/${file}.js`;
  if(!moved)return import(join(process.cwd(),old));
  const row=moves.find(f=>f.old===old);
  if(stores.has(file)){
    const [store,identity]=stores.get(file);
    assert.deepEqual(row.destinations.toSorted(),label==='M'?[store]:[store,identity].sort());
    return import(join(process.cwd(),store));
  }
  assert.equal(row.destinations.length,1);
  return import(join(process.cwd(),row.destinations[0]));
};
const {createControlDBClient,APPLICATION_STATE_TABLE_NAME,resolveExecutionPayloadStoreId}=await core('lib/config/db');
const {createLedgerServiceOwnership,createLedgerServiceId}=await core('lib/db/tables/ledger-service-lifecycle');
const {createLocalApplicationActivation,getLocalApplicationRunCreationFence,getLocalApplicationServiceStartFence}=await core('lib/db/tables/local-application-activation');
const {createCoordinatorAuthority}=await core('lib/db/tables/coordinator-authority');
const {findLocalStoreHost,isLocalStoreHostClient}=await core('runtime/local-store-host');
const {runLocalResidentActivityService}=await core('runtime/services/resident-activity-worker');
const {ARTIFACT_RUNTIME_KIND,ARTIFACT_RUNTIME_SCHEMA_VERSION}=await core('resources/builds/lib/revision-runtime-assets');
const {createApplicationRevision,SOURCE_TREE_INPUT_FORMAT,DEPENDENCY_LOCK_INPUT_FORMAT,RUNTIME_INPUT_FORMAT}=await core('runtime/application-revision');
const appId='probe-hand-off';
const serviceId=createLedgerServiceId({appId});
const contract={schemaVersion:4,app:{id:appId},cli:{entrypoint:{kind:'node',path:'cli.js',export:'main'}},activities:{noop:{entrypoint:{kind:'node',path:'empty.js',export:'noop'}}}};
const input=format=>({format,digest:{algorithm:'sha256',value:createHash('sha256').update(format).digest('base64url')}});
const revision=createApplicationRevision({contract,inputs:{source:input(SOURCE_TREE_INPUT_FORMAT),dependencies:input(DEPENDENCY_LOCK_INPUT_FORMAT),runtime:input(RUNTIME_INPUT_FORMAT)}});
const target={nodeVersion:'24.13.1',platform:'linux',architecture:'arm64',libc:'glibc'};
const execution={kind:'embedded',manifest:{...contract,targets:[target]},embeddedRevision:{revision,runtime:{schemaVersion:ARTIFACT_RUNTIME_SCHEMA_VERSION,kind:ARTIFACT_RUNTIME_KIND,appId,revisionId:revision.revisionId,target}}};
const source={artifactId:'waf1_'+'A'.repeat(43),revisionId:revision.revisionId};
const other={artifactId:'waf1_'+'B'.repeat(42)+'A',revisionId:'wrv1_'+'B'.repeat(42)+'A'};
const root=process.argv[2]??realpathSync(mkdtempSync(join(tmpdir(),'q-handoff-')));
const controlPath=join(root,'control'),payloadPath=join(root,'payloads'),tableName='wharfie-execution-ledger-v10';
const configuration={adapterName:'lmdb',controlPath,tableName,payloadPath,payloadStoreId:resolveExecutionPayloadStoreId(payloadPath),sessionPath:join(root,'sessions')};
const applicationStateConfiguration={adapterName:'lmdb',storePath:join(root,'application-state'),tableName:APPLICATION_STATE_TABLE_NAME};
if(process.argv[2]) {
  const controller=new AbortController();
  process.once('SIGTERM',()=>controller.abort());
  try {
    const outcome=await runLocalResidentActivityService({execution,artifactId:source.artifactId,configuration,applicationStateConfiguration,signal:controller.signal},{});
    process.send({outcome});
  } catch(e) {
    process.send({name:e.name,code:e.code,message:e.message,stack:e.stack.split('\n').slice(1,5).map(s=>s.replace(process.cwd(),''))});
    process.exitCode=1;
  }
} else {
  const opened=new Set(),running=new Set();
  async function open() {
    const db=await createControlDBClient('lmdb',{path:controlPath,ledgerTable:tableName,routeWrites:true});
    opened.add(db);
    const ctx={db,tableName};
    return {db,activation:createLocalApplicationActivation(ctx),ownership:createLedgerServiceOwnership(ctx),authority:createCoordinatorAuthority(ctx)};
  }
  async function close(db) {
    await db.close();
    opened.delete(db);
  }
  async function resident() {
    const child=fork(new URL(import.meta.url),[root],{timeout:15000,killSignal:'SIGKILL'});
    running.add(child);
    const exit=once(child,'exit').then(x=>{running.delete(child);return x});
    const result=once(child,'message').then(([m])=>m);
    const deadline=Date.now()+8000;
    while(!(await findLocalStoreHost({storePath:controlPath}))) {
      if(child.exitCode!==null || Date.now()>=deadline)throw Error('resident unavailable: '+JSON.stringify(await result));
      await delay(10);
    }
    const client=await open();
    assert(isLocalStoreHostClient(client.db));
    while(Date.now()<deadline) {
      const lifecycle=await client.ownership.getLifecycle({serviceId});
      if(lifecycle?.status==='READY')return {...client,lifecycle,result,exit,child};
      await delay(10);
    }
    throw Error('resident not READY');
  }
  async function held(client,first,activation) {
    const state={db:client.db,tableName,appId,revisionId:source.revisionId};
    const closed=e=>e.name==='LocalApplicationAdmissionClosedError';
    const prior=await client.authority.get({appId});
    const owner=await client.ownership.getOwnership({serviceId});
    assert.equal(owner.sessionId,first.lifecycle.sessionId);
    assert.equal(owner.sessionId,prior.coordinatorId);
    assert.equal(prior.status,'ACTIVE');
    for(let i=0;i<3;i++) {
      await delay(1050);
      assert.equal(first.child.exitCode,null);
      assert.deepEqual(await client.activation.get({appId}),activation);
      const live=await client.ownership.getLifecycle({serviceId});
      assert.equal(live.generation,first.lifecycle.generation);
      assert.equal(live.status,'READY');
      assert.equal(live.artifactId,source.artifactId);
      assert.equal(live.sessionId,owner.sessionId);
      assert.deepEqual(await client.ownership.getOwnership({serviceId}),owner);
      assert.deepEqual(await client.authority.get({appId}),prior);
      await assert.rejects(getLocalApplicationRunCreationFence(state),closed);
      await assert.rejects(getLocalApplicationServiceStartFence({...state,artifactId:other.artifactId}),closed);
      await getLocalApplicationServiceStartFence({...state,artifactId:source.artifactId});
    }
    await close(client.db);
    first.child.kill('SIGTERM');
    assert.deepEqual(await first.exit,[0,null]);
    const stopped=await open();
    assert.deepEqual(await stopped.activation.get({appId}),activation);
    assert.equal((await stopped.ownership.getLifecycle({serviceId})).status,'STOPPED');
    assert.equal(await stopped.ownership.getOwnership({serviceId}),null);
    assert.equal((await stopped.authority.get({appId})).status,'RELEASED');
    await close(stopped.db);
    console.log({base,phase:activation.phase,samples:3,exactOwner:true,wrongArtifactRejected:true,runAdmission:'closed',authority:'RELEASED',shutdown:await first.result});
  }
  try {
    const seed=await open();
    const {activation:{transition:{transitionId}}}=await seed.activation.beginInstall({appId,target:source});
    await seed.activation.markQuiescent({appId,transitionId});
    await seed.activation.markSelected({appId,transitionId,destination:'target'});
    await seed.activation.markActivating({appId,transitionId});
    await seed.activation.completeActivation({appId,transitionId});
    await close(seed.db);
    const first=await resident();
    const start=Date.now();
    const {activation}=await first.activation.beginChange({appId,action:'update',source,target:other});
    assert.equal(activation.phase,'QUIESCING');
    const observing=await open();
    assert(isLocalStoreHostClient(observing.db));
    assert.deepEqual(await observing.activation.get({appId}),activation);
    await close(first.db);
    if(proposal) await held(observing,first,activation);
    else {
    const error=await first.result;
    const elapsed=Date.now()-start;
    console.log({base,schedules:0,phase:activation.phase,elapsed,error});
    assert.deepEqual(await first.exit,[1,null]);
    assert.equal(error.name,'LocalApplicationAdmissionClosedError');
    assert.equal(error.code,'WHARFIE_LOCAL_APPLICATION_ADMISSION_CLOSED');
    assert.match(error.message,/run-creation/);
    assert(error.stack.some(line=>line.includes('probeAuthority')));
    await assert.rejects(observing.activation.get({appId}),e=>{
      console.log({disconnected:e.code,message:e.message});
      return e.code==='local-store-host-read' && e.message==='The local store host closed the connection.';
    });
    await close(observing.db);
    const stopped=await open();
    assert.deepEqual(await stopped.activation.get({appId}),activation);
    assert.equal((await stopped.ownership.getLifecycle({serviceId})).status,'STOPPED');
    assert.equal(await stopped.ownership.getOwnership({serviceId}),null);
    assert.equal((await stopped.authority.get({appId})).status,'RELEASED');
    await close(stopped.db);
    const second=await resident();
    assert.equal(second.lifecycle.generation,first.lifecycle.generation+1);
    assert.equal(second.lifecycle.artifactId,source.artifactId);
    assert.equal(second.lifecycle.revisionId,source.revisionId);
    assert.deepEqual(await second.activation.get({appId}),activation);
    await close(second.db);
    second.child.kill('SIGTERM');
    assert.deepEqual(await second.exit,[0,null]);
    console.log({prior:'STOPPED',authority:'RELEASED',unchanged:true,ready:[first.lifecycle.generation,second.lifecycle.generation],shutdown:await second.result});
    }
  } finally {
    await Promise.allSettled([...opened].map(close));
    await Promise.all([...running].map(c=>{const done=once(c,'exit');c.kill('SIGKILL');return done}));
    rmSync(root,{recursive:true,force:true});
  }
}
