"""Record crate targets, resolved features and exact bridge/fixture test lists."""
from pathlib import Path
from collections import Counter
import os, sys, json, subprocess as sp, re, difflib, fcntl
area=Path(__file__).resolve().parent.parent
exclusive=(area/'local-proof.lock').open('a')
fcntl.flock(exclusive,fcntl.LOCK_EX)
label=sys.argv[1]
assert label in ('F','H')
out=area/label
root=Path.cwd()
sha=sp.check_output(['git','rev-parse','HEAD'],text=True).strip()
assert json.loads((out/'env.json').read_text())['sha']==sha
assert not sp.check_output(['git','status','--porcelain'])
os.environ.update(PATH=f"{Path.home()}/.nvm/versions/node/v24.13.1/bin:{Path.home()}/.cargo/bin:"+os.environ['PATH'],
                  RUSTUP_TOOLCHAIN='1.100.1',CARGO_BUILD_JOBS='2',CARGO_NET_OFFLINE='true')
os.environ.pop('WHARFIE_APP_DIR',None)
sdk='sdk/rust'
bridge='experiments/rust-runtime'
apps=bridge if label=='F' else sdk
def inventory(lane,manifest,flags,app=None):
    target=out/('bridge-target' if manifest==bridge and not lane.startswith('apps') else 'rust-target')
    args=['cargo','test','--locked','--manifest-path',manifest+'/Cargo.toml',*flags,'--','--list']
    if lane.endswith('ignored'):args+=['--ignored']
    env=dict(os.environ,CARGO_TARGET_DIR=str(target))
    if app:env['WHARFIE_APP_DIR']=str(root/app)
    log=out/(lane+'.log')
    done=out/(lane+'.done')
    if done.exists():
        assert done.read_text()==sha
        return
    print(lane,args,app,flush=True)
    with log.open('x') as f:
        r=sp.run(args,stdout=f,stderr=sp.STDOUT,env=env)
    if lane=='workflow-list' and undeclared:
        assert r.returncode!=0 and 'Build on a declared workflow-crash-source target' in log.read_text()
        print('Confirmed unsupported workflow-crash-source target',os.uname().machine,label,flush=True)
        return
    if r.returncode: print(log.read_text()[-1400:])
    r.check_returncode()
    done.write_text(sha)
def listing(file):
    group=None
    lines=[]
    for row in file.read_text().splitlines():
        row=row.strip()
        if row.startswith('Running '):
            group=re.sub(r'-[0-9a-f]{16}$','',row.split('/')[-1].rstrip(')'))
            if label=='F' and file.name.startswith('apps') and group=='steady_file':group='fixture_steady_file'
        elif row.startswith('Doc-tests '):group=row
        elif row.endswith((': test',': benchmark')):
            assert group
            lines.append(group+' '+row)
    assert lines,file
    return sorted(lines)
def catalog(out):
    targets={}
    deps={}
    for ws in ('sdk-rust','experiments-rust-runtime'):
        data=json.loads((out/(ws+'-meta.log')).read_text())
        directory=Path(data['workspace_root'])
        packages={p['id']:p for p in data['packages']}
        resolved={}
        for node in data['resolve']['nodes']:
            p=packages[node['id']]
            resolved[p['name']+'@'+p['version']]=sorted(node['features'])
        deps[ws]=resolved
        for local in data['workspace_members']:
            p=packages[local]
            assert p['name'] not in targets
            names=[]
            for t in p['targets']:
                name=t['name']
                src=os.path.relpath(t['src_path'],directory.parents[1])
                if out.name=='F' and p['name']=='resident-apps':
                    src=src.replace('experiments/rust-runtime/apps/','sdk/rust/apps/').replace('/bin/steady-file/','/bin/fixture-steady-file/')
                    if name=='steady-file':name='fixture-steady-file'
                names.append([name,t['kind'],src])
            targets[p['name']]=sorted(names)
    return targets,deps
inventory('sdk-list',sdk,['--workspace',*(['--exclude','resident-apps'] if label=='H' else []),'--all-features'])
inventory('apps-list',apps,['-p','resident-apps'])
inventory('apps-ignored',apps,['-p','resident-apps'])
bundled=['-p','steady-file-rs','--features','bundled-node']
inventory('bridge-list',bridge,bundled)
inventory('bridge-ignored',bridge,[*bundled,'--test','crash'])
inventory('hello-ignored',bridge,[*bundled,'--test','crash'],'examples/hello-world/showcase/resumable-hello/app')
inventory('typed-list',bridge,[*bundled,'--test','named','--test','daemon'],'experiments/rust-runtime/tests/typed-app')
undeclared=sys.platform=='linux' and os.uname().machine=='aarch64'
inventory('workflow-list',bridge,[*bundled,'--test','daemon'],'test/fixtures/apps/workflow-crash')
tests={k:listing(out/(k+'.log')) for k in ('sdk-list','apps-list','apps-ignored','bridge-list','bridge-ignored','hello-ignored','typed-list','workflow-list') if not (k=='workflow-list' and undeclared)}
print('tests (including ignored)',{k:len(v) for k,v in tests.items()})
assert len(tests['apps-ignored'])>=6 and len(tests['bridge-ignored'])==len(tests['hello-ignored'])==1
targets,deps=catalog(out)
info=dict(sha=sha,targets=targets,features=deps,tests=tests,workflowCrashRefused=undeclared)
(out/'rust-catalog.json').write_text(json.dumps(info,indent=2,sort_keys=True)+'\n')
if label=='H':
    before=json.loads((area/'F/rust-catalog.json').read_text())
    deltas={}
    for ws,after in deps.items():
        old=before['features'][ws]
        deltas[ws]={k:[old.get(k),after.get(k)] for k in sorted(set(old)|set(after)) if old.get(k)!=after.get(k)}
    (out/'rust-features-diff.json').write_text(json.dumps(deltas,indent=2)+'\n')
    print('feature deltas for review',{ws:len(entries) for ws,entries in deltas.items()})
    assert before['targets']==targets
    assert before['workflowCrashRefused']==undeclared and before['tests'].keys()==tests.keys()
    for lane,new in tests.items():
        removed=Counter(before['tests'][lane])-Counter(new)
        added=Counter(new)-Counter(before['tests'][lane])
        print(lane,'removed',removed,'added',added)
        assert not removed
assert not sp.check_output(['git','status','--porcelain'])
