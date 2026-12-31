// Drive the packaged host in child processes (including its actual stdin)
// without a real owner, writable store, service or credentials. Record stdout,
// stderr, exit status and boundary calls separately, without normalization.
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,rmSync,mkdtempSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
const area=fileURLToPath(new URL('../',import.meta.url));
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const pins=read(join(area,'tools/runs.json'));
const [stage,child,repo,...argv]=process.argv.slice(2);
assert(['F','operator','H'].includes(stage));
const packaged=stage==='F'?'src/core/resources/builds/actor-system-cli':'src/cli/packaged';
const appId='run-output-command-demo',revisionId='wrv1_'+'A'.repeat(43),runId='run-one';
const privateValue='private-sentinel-32a5';
if(child){
  const args=['node','wharfie',...argv];
  const loader=f=>import(pathToFileURL(resolve(repo,packaged,f)));
  const calls=[];
  process.on('exit',()=>writeFileSync(3,JSON.stringify(calls)));
  if(child==='plain'||child==='mcp'){
    await (await loader(child==='plain'?'index.js':'with-mcp.js')).default(args);
  }else{
    const {createProgram}=await loader('index.js');
    const cmd=createProgram({
      async resolveExpectedIdentity(){
        calls.push('identity');
        if(child==='deny')throw Error(privateValue);
        return {appId,revisionId};
      },
      readRunOutput(request){
        calls.push(['read',request]);
        if(child==='malformed')return {secret:privateValue,outputs:['\x1b[2J']};
        return {scope:{appId,revisionId,runId},snapshot:{runKind:'manual',status:'RUNNING',version:1,lastSequence:1},outputs:[],terminal:null};
      },
      async deliverWorkflowSignal(request){
        calls.push(['deliver',request]);
        return {applied:false,outcome:'unknown-run'};
      },
      async takeoverCoordinatorAuthority(){calls.push('takeover');throw Error(privateValue)},
    });
    await cmd.parseAsync(args);
  }
}else{
  const root=stage==='F'?resolve('../wharfie-cutover-baseline'):process.cwd();
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  const sha=git('rev-parse','HEAD');
  const out=join(area,stage);
  assert.equal(git('status','--porcelain'),'');
  if(stage==='operator')assert.equal(git('merge-base',pins.verifiedP,sha),pins.verifiedP);
  else assert.equal(sha,read(join(out,'env.json')).sha);
  const sandbox=mkdtempSync(join(out,'dialogs-'));
  const workflow=stage==='F'?'src/core/lib/ledger/workflow-execution-contract.js':'src/ledger/records/workflow-execution-contract.js';
  const {createWorkflowRunId}=await import(pathToFileURL(join(root,workflow)));
  const signalRun=createWorkflowRunId({appId,idempotencyKey:'signal-command-run'});
  const result=[];
  function check(mode,args,exit,count,input=''){
    const proc=spawnSync(process.execPath,[fileURLToPath(import.meta.url),stage,mode,root,...args],{
      cwd:sandbox,encoding:'utf8',input,timeout:30000,stdio:['pipe','pipe','pipe','pipe'],
      env:{HOME:sandbox,TMPDIR:sandbox,PATH:process.env.PATH,LANG:'C',NO_COLOR:'1',TZ:'UTC'}
    });
    assert.ifError(proc.error);assert.equal(proc.signal,null);
    const calls=JSON.parse(proc.output[3]);
    result.push({mode,args,input,exit:proc.status,stdout:proc.stdout,stderr:proc.stderr,calls});
    const diag=JSON.stringify(result.at(-1)).slice(0,600);
    assert.equal(proc.status,exit,diag);
    assert.equal(calls.length,count,diag);
    assert(!calls.includes('takeover'),diag);
    assert(!(proc.stdout+proc.stderr).includes(privateValue),diag);
    console.log(stage,args.slice(0,2).join(' '),mode,proc.status,calls.length);
    return result.at(-1);
  }
  try{
    const help=check('plain',['--help'],0,0);
    const opt=check('mcp',['--help'],0,0);
    assert(!help.stdout.includes('mcp')&&opt.stdout.includes('mcp'));
    check('plain',['mcp'],1,0);
    check('deny',['service','update','--help'],0,0);
    check('deny',['signal','--bad-flag'],1,0);
    for(const name of ['output','logs']){
      const args=[name,'--run-id',runId,...(name==='logs'?['--attempt-id','attempt-1']:[])];
      for(const flags of [[],['--json']]){
        const denied=check('deny',[...args,...flags],1,0);
        assert.match(denied.stderr,/--confirm-sensitive-output/);
        assert.equal(denied.stdout,'');
      }
    }
    const output=['output','--run-id',runId,'--confirm-sensitive-output','--json'];
    const malformed=check('malformed',output,1,2);
    assert.equal(malformed.stdout,'');
    assert.match(malformed.stderr,/No partial output/);
    const ok=check('ok',output,0,2);
    assert.deepEqual(ok.calls,['identity',['read',{appId,runId}]]);
    assert.equal(JSON.parse(ok.stdout).scope.revisionId,revisionId);
    const signal=['signal','--run-id',signalRun,'--signal','approval','--delivery-id','delivery-1','--json','--payload'];
    check('deny',[...signal,'{'],1,0);
    const missing=check('ok',[...signal,JSON.stringify({x:privateValue})],1,2);
    assert.equal(JSON.parse(missing.stdout).outcome,'unknown-run');
    assert.equal(missing.calls[1][1].expectedAppId,appId);
    const takeover=['coordinator','takeover','--coordinator-id','temporary','--request-id','proof','--json','--inspection-stdin'];
    check('deny',takeover,1,0,'{}');
    for(const stdin of ['','{"invalid":','[]','{}\n{}']){
      check('ok',[...takeover,'--confirm-authority-replacement'],1,1,stdin);
    }
    assert.equal(result.length,18);
    assert.equal(git('rev-parse','HEAD'),sha);
    assert.equal(git('status','--porcelain'),'');
    const path=join(out,'host-transcripts.json');
    writeFileSync(path,JSON.stringify({sha,result},null,2)+'\n',{flag:'wx'});
    if(stage!=='F')assert.deepEqual(result,read(join(area,'F/host-transcripts.json')).result);
  }finally{
    rmSync(sandbox,{recursive:true,force:true});
  }
}
