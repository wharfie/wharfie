"""Exercise the same frozen race schedules against both versions. Only a
private archive copy gets the instrumented test, never the source checkout."""
import os,sys,subprocess as sp,json,hashlib,tempfile,fcntl,collections
from pathlib import Path
area=Path(__file__).resolve().parents[1]
pins=json.loads((area/'tools/runs.json').read_text())
def git(*args):return sp.check_output(['git',*args],text=True).strip()

stage=sys.argv[1]
assert stage in ('F','P','ledger','H')
out=area/stage
out.mkdir(exist_ok=True)
lock=(area/'local-proof.lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX)
sha=pins['base'] if stage=='F' else git('rev-parse','HEAD')
if stage=='ledger':
    assert git('merge-base',sha,pins['verifiedP'])==pins['verifiedP']
else:
    assert json.loads((out/'env.json').read_text())['sha']==sha
assert not git('status','--porcelain')
old='test/runtime/execution-ledger-transaction-fences.test.js'
new='test/ledger/execution-ledger-transaction-fences.test.js'
assert not git('diff','--name-only',pins['base'],pins['pre'],'--','src','test/helpers','test/run-jest.js','package*.json')
def cat(rev,path):
    return sp.check_output(['git','show',rev+':'+path],text=True)
ref=cat(pins['pre'],old)
mapped=cat(pins['verifiedM'],new)
# Only imports and JSDoc file references differ.
for item in json.loads(cat(pins['verifiedM'],'docs/plans/agent-reorg-map.json'))['files']:
    if item['old'].startswith('src/') and item['destinations']:
        ref=ref.replace('../../'+item['old']+"'",'../../'+item['destinations'][0]+"'")
assert ref==mapped
test=old if stage=='F' else new
raw=cat(pins['pre'],old) if stage=='F' else mapped
changes=[
  ('async function acrossAdapters(run) {',"""import { appendFileSync } from 'node:fs';
let ordinal = 0;
const observations = [];
function recordError(e) {
  observations.push({kind: 'error', name:e.name, message:e.message, code:e.code});
  throw e;
}
async function acrossAdapters(run) {
  const scenario = ++ordinal;"""),
  ('const h = await setup(db, root);','observations.length = 0;\n        const h = await setup(db, root);'),
  ('expect(write(first)).rejects','expect(write(first).catch(recordError)).rejects'),
  ('expect(delayed).rejects','expect(delayed.catch(recordError)).rejects'),
  ('const replay = await delayed;',"""const replay = await delayed;
      observations.push({kind:'replay', replay});"""),
  ('expect(await rows(tx)).toEqual([',"""observations.push({kind:'committed', rows:await rows(tx)});
    expect(await rows(tx)).toEqual(["""),
  ('if (adapter === adapters[0]) reference = result;',"""appendFileSync(process.env.FENCE_RECORDS, JSON.stringify({scenario, adapter:adapter.name, result, observations},
          (_,v)=>v===undefined?{'@cutover-undefined':true}:v)+'\\n', {mode:0o600});
        if (adapter === adapters[0]) reference = result;""")
]
for pattern,replacement in changes:
    assert raw.count(pattern)==1,pattern
    raw=raw.replace(pattern,replacement)
def digest(b):
    return hashlib.sha256(b).hexdigest()
records=out/'fence-records.jsonl'
assert not records.exists()
with tempfile.TemporaryDirectory(dir=out,prefix='fence-') as cwd,(out/'fence.log').open('x') as log:
    cwd=Path(cwd)
    archive=sp.check_output(['git','archive','--format=tar',sha])
    sp.run(['tar','-xf','-'],input=archive,cwd=cwd,check=True)
    runenv=dict(os.environ,FENCE_RECORDS=str(records),WHARFIE_TEST_LOW_MEMORY='1',TZ='UTC')
    (cwd/test).parent.mkdir(exist_ok=True)
    (cwd/test).write_text(raw)
    for cmd in [['npm','ci','--offline','--no-audit','--no-fund'],
                ['npm','test','--','--runInBand','--runTestsByPath',test,'--json','--outputFile='+str(out/'fence-results.json')]]:
        s=sp.run(cmd,cwd=cwd,env=runenv,stdout=log,stderr=sp.STDOUT)
        if s.returncode:print((out/'fence.log').read_text()[-1400:])
        s.check_returncode()
tests=json.loads((out/'fence-results.json').read_text())
assert tests['success'] and tests['numTotalTests']==tests['numPassedTests']==5
data=[json.loads(s) for s in records.read_text().splitlines()]
assert len(data)==15
for i in range(1,6):
    matched=[item for item in data if item['scenario']==i]
    assert len(matched)==3 and {r['adapter'] for r in matched}=={'vanilla','lmdb','dynamodb'}
    for r in matched:
        assert r['result']==matched[0]['result'] and r['observations']==matched[0]['observations']
counts=collections.Counter(o['kind'] for item in data for o in item['observations'])
assert counts==dict(error=39,replay=9,committed=12),counts
if stage!='F':
    assert (area/'F/fence-records.jsonl').read_bytes()==records.read_bytes(),'inspect byte-level differences'
info=dict(sha=sha,tree=git('rev-parse',sha+'^{tree}'),input=digest(raw.encode()),archive=digest(archive),
          traces=len(data),requests=sum(len(r['result']['requests']) for r in data),
          observations=counts,bytes=records.stat().st_size,sha256=digest(records.read_bytes()))
print(stage,info)
(out/'fence.json').write_text(json.dumps(info,indent=2)+'\n')
