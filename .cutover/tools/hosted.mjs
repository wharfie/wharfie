// Replay the hosted aggregation from the downloaded manifests and raw maps.
// Use the actual Git object inventory, not globs supplied by the candidate.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync,mkdtempSync,symlinkSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve,relative} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const [label]=process.argv.slice(2);
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const out=join(root,label);
const json=p=>JSON.parse(readFileSync(p,'utf8'));
const sh=(...argv)=>execFileSync(argv[0],argv.slice(1),{encoding:'utf8'}).trim();
const git=(...args)=>sh('git',...args);
const env=json(join(out,'env.json'));
const base=json(join(root,'F/env.json'));
const ref=json(join(root,'F/hosted.json'));
const ci=json(join(out,'hosted.json'));
const attempt=String(ci.attempt);
const dir=join(out,`hosted-${attempt}`);
assert.equal(git('rev-parse','HEAD'),env.sha);
assert.equal(git('rev-parse','HEAD^{tree}'),env.tree);
assert.equal(git('status','--porcelain'),'');
assert.equal(ci.headSha,env.sha);
assert.equal(ci.status,'completed');
assert.equal(ci.conclusion,'success');
const cases=json(join(process.env.OUT,'cases.json'));
assert.deepEqual(label==='F'?cases.baselineRun:cases.run,{runId:ci.url.split('/').at(-1),attempt,sha:label==='F'?env.sha:cases.merge});
const names=run=>run.jobs.map(j=>j.name).sort();
assert.equal(new Set(names(ref)).size,23);
assert.deepEqual(names(ci),names(ref));
assert(ci.jobs.every(j=>j.conclusion==='success'));
const runId=ci.url.split('/').at(-1);
const artifacts=readdirSync(dir);
const summaryFiles=artifacts.filter(a=>a.startsWith(`wharfie-coverage-${runId}-${attempt}`));
assert.equal(summaryFiles.length,1);
const summary=json(join(dir,summaryFiles[0],'jest-summary.json'));
const run=summary.run;
assert.equal(run.runId,runId);
assert.equal(run.attempt,attempt);
assert.match(run.sha,/^[a-f0-9]{40}$/);
if(ci.event==='pull_request'){
  const merged=JSON.parse(sh('gh','api',`repos/wharfie/wharfie/git/commits/${run.sha}`));
  assert.equal(merged.sha,run.sha);
  assert.equal(merged.tree.sha,env.tree);
  assert.deepEqual(merged.parents.map(p=>p.sha),[base.sha,env.sha]);
}else{
  assert.equal(ci.event,'workflow_dispatch');
  assert.equal(run.sha,env.sha);
}
const files=git('ls-tree','-r','--name-only',env.sha).split('\n');
const suites=files.filter(f=>/^test\/.*\.test\.js$/.test(f)).sort();
const sources=files.filter(f=>/^(src|quarantine)\/.*\.js$/.test(f)).sort();
const expected={full:suites};
const stage=mkdtempSync(join(out,'aggregate-'));
try{
  for(const shard of ['1','2','full']){
    const name=`wharfie-jest-${runId}-${attempt}-${shard}`;
    const from=join(dir,name);
    const m=json(join(from,'manifest.json'));
    assert.deepEqual(m.run,run);
    assert.equal(m.shard,shard);
    const cases=m.suites.map(s=>relative(m.root,s.name)).sort();
    if(shard==='full')assert.deepEqual(cases,suites);
    else expected[shard]=cases;
    symlinkSync(from,join(stage,name),'dir');
  }
  const {aggregate}=await import(pathToFileURL(resolve('test/ci-jest.js')));
  const replay=aggregate(stage,run,expected,sources,{branches:70,functions:80,lines:75,statements:75},true);
  assert.deepEqual(replay.failures,[]);
  assert.deepEqual(replay.merged,replay.reference);
  assert.deepEqual(replay,summary);
  const receipt={sha:env.sha,tree:env.tree,run,jobCount:ci.jobs.length,shards:[expected['1'].length,expected['2'].length],full:suites.length,sources:sources.length,global:summary.merged.global};
  writeFileSync(join(process.env.OUT,`hosted-${label}-checked.json`),JSON.stringify(receipt,null,2)+'\n');
  console.log(receipt);
}finally{
  rmSync(stage,{recursive:true,force:true});
}
