// Preserve case identities, labels, dispatch/orphan counts, recovery results
// and ordering independently of the live source and inspector checks.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';
const area=fileURLToPath(new URL('../',import.meta.url));
const load=f=>JSON.parse(readFileSync(f,'utf8'));
const pins=load(join(area,'tools/runs.json'));
const stage=process.argv[2];
assert(['F','M','P','H'].includes(stage));
const table='scripts/packaging/sea/breakpoints.js';
const mf=load(stage==='H'?process.env.FINAL_MAP:'docs/plans/agent-reorg-map.json');
assert.equal(pins.base,mf.base);
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const sha=git('rev-parse','HEAD');
assert.equal(git('status','--porcelain'),'');
assert.equal(sha,stage==='F'?pins.pre:load(join(area,stage,'env.json')).sha);
const data=git('show',pins.pre+':'+table);
const pre=await import('data:text/javascript;base64,'+Buffer.from(data).toString('base64'));
const now=await import(pathToFileURL(resolve(table)));
const byId=group=>group.map(s=>s.id);
const all=v=>[...v.SEA_BREAKPOINT_INVENTORY,...v.HARNESS_BREAKPOINT_INVENTORY];
const canonical=v=>{
  const ids=new Map(v.SEA_BREAKPOINT_INVENTORY.map(s=>[s.breakpoint,s.id]));
  assert.equal(ids.size,31);
  const content={};
  for(const [name,value] of Object.entries(v)){
    if(name.endsWith('_INVENTORY'))continue;
    const asID=stop=>{
      assert(ids.has(stop),name);
      return ids.get(stop);
    };
    if(Array.isArray(value)){
      content[name]=value.map(row=>row.breakpoint?{...row,breakpoint:asID(row.breakpoint)}:row);
    }else content[name]=typeof value==='object'?asID(value):value;
  }
  return content;
};
assert.deepEqual(canonical(now),canonical(pre));
assert.deepEqual(byId(now.SEA_BREAKPOINT_INVENTORY),byId(pre.SEA_BREAKPOINT_INVENTORY));
assert.deepEqual(byId(now.HARNESS_BREAKPOINT_INVENTORY),byId(pre.HARNESS_BREAKPOINT_INVENTORY));
const inputs=new Map(mf.files.map(r=>[r.old,r]));
const sites=all(pre),after=all(now);
assert.equal(sites.length,36);
const ids=mf.files.flatMap(r=>r.faultIds);
const phases=['quiescing','quiescent','selected','activating','active'];
const linux=['forward','restore'].flatMap((dir,i)=>phases.map((p,j)=>`linux:${dir}:${1+4*i+j}:${p}`));
assert.deepEqual(ids.toSorted(),[...byId(sites),...linux].sort());
const moves=[];
for(let i=0;i<sites.length;i++){
  const old=sites[i],newer=after[i];
  const record=inputs.get(old.breakpoint.sourceSuffix);
  assert(record.faultIds.includes(old.id),old.id);
  const destinations=stage==='F'?[record.old]:record.destinations;
  assert(destinations.includes(newer.breakpoint.sourceSuffix),old.id);
  if(old.harness){
    const mapped=stage==='F'?[old.harness]:inputs.get(old.harness).destinations;
    assert(mapped.includes(newer.harness));
  }
  assert.deepEqual(old.intendedHits,newer.intendedHits,old.id);
  assert.equal(old.injected,newer.injected,old.id);
  assert.equal(old.phase?.side,newer.phase?.side,old.id);
  const body=({breakpoint:{sourceSuffix,...target},harness,...rest})=>({...rest,...target});
  if(stage==='H'&&/\/execution-ledger(-operator)?\.js$/.test(record.old)){
    moves.push({id:old.id,before:old,after:newer});
  }else assert.deepEqual(body(old),body(newer),old.id);
}
if(stage==='H')assert.equal(moves.length,14);
const report={sha,pre:pins.pre,ordered:byId(after),linux,moves,scenarios:canonical(now)};
// The table came from preparation. Never present this as a live proof on F.
const path=stage==='F'?join(area,'observer','preparation-stops.json'):join(area,stage,'stops.json');
writeFileSync(path,JSON.stringify(report,null,2)+'\n');
console.log('Checked preparation case tables and all',report.ordered.length,'source stops;',moves.length,'retargeted for review.');
