"""Hosted comparison of the installed selections, tarball bytes and program roots."""
from collections import Counter
from pathlib import Path
import os,json,subprocess as sp,tarfile,hashlib
D=Path(os.environ['D'])
OUT=Path(os.environ['OUT'])
F,H=Path(os.environ['F']),Path.cwd()
def load(f):return json.loads(f.read_text())
def save(f,data):(OUT/f).write_text(json.dumps(data,indent=2)+'\n')
def run(root,*args):
    return sp.check_output(args,cwd=root,text=True)
mf=load(H/'docs/plans/agent-reorg-map.json')
entries={r['old']:r for r in mf['files']}
def moved(paths):
    return {new for path in paths for new in entries[path]['destinations']}
def inventory(label,name):
    directory=D/label
    root=H if label=='H' else F
    if label=='F':
        extra=[] if name=='core' else ['--workspace','packages/aws']
        manifest=run(root,'npm','pack','--ignore-scripts','--json','--pack-destination',str(directory),*extra)
        (directory/(name+'.json')).write_text(manifest)
    pack,=load(directory/(name+'.json'))
    files={}
    with tarfile.open(directory/pack['filename']) as tar:
        for m in tar:
            assert m.isfile() and m.name.startswith('package/')
            rel=m.name[8:]
            assert rel not in files and '..' not in Path(rel).parts
            files[rel]=[m.mode,m.size,hashlib.sha256(tar.extractfile(m).read()).hexdigest()]
    assert {f['path']:[f['mode'],f['size']] for f in pack['files']}=={p:v[:2] for p,v in files.items()}
    save(f'{label}-{name}-inventory.json',files)
    return files
for name in ['core','aws']:
    before,after=inventory('F',name),inventory('H',name)
    if name=='aws':
        assert before==after and len(before)==4
        continue
    assert len(before)==460
    mapped={s for s in moved(before) if not s.startswith('quarantine/')}
    assert mapped==after.keys(),(mapped-after.keys(),after.keys()-mapped)
    changed={}
    for src,old in before.items():
        for dst in entries[src]['destinations']:
            if dst not in mapped: continue
            assert after[dst][0]==old[0],dst
            assert after[dst][1:]==[H.joinpath(dst).stat().st_size,hashlib.sha256(H.joinpath(dst).read_bytes()).hexdigest()],dst
            if old!=after[dst]:changed.setdefault(src,[]).append(dst)
    save('changed-package-paths.json',changed)
    print('Tarball inventory',len(before),len(after),len(changed),flush=True)
def types(repo,config):
    files=run(repo,'node_modules/.bin/tsc','-p',config,'--listFilesOnly')
    return {str(Path(s).relative_to(repo)) for s in files.splitlines() if Path(s).is_relative_to(repo) and 'node_modules' not in Path(s).parts}
programs={}
checked={}
for config in ['tsconfig.json','tsconfig.app-implementation.json','tsconfig.test.json','tsconfig.sea-verifier.json']:
    old=types(F,config)
    new=types(H,config)
    checked[config]=new
    programs[config]=dict(before=len(old),after=len(new),missing=sorted(moved(old)-new),added=sorted(new-moved(old)))
    print(config,len(old),len(new),'review',len(moved(old)-new),len(new-moved(old)),flush=True)
    save('type-programs.json',programs)
    if config=='tsconfig.json':
        assert not {p for p in moved(old)-new if p.startswith(('src/','quarantine/'))}
tracked=set(run(H,'git','ls-files').splitlines())
app=checked['tsconfig.app-implementation.json']
assert {'src/app.js','src/single-node-deployment.js'}<=app
assert {p for p in tracked if p.startswith(('src/','quarantine/')) and p.endswith('.js')}<=checked['tsconfig.json']|app
assert {p for p in tracked if p.startswith('test/') and p.endswith('.test.js')}<=checked['tsconfig.test.json']
assert {p for p in tracked if p.startswith('scripts/packaging/sea/') and p.endswith('.js')}<=checked['tsconfig.sea-verifier.json']
assert load(H/'tsconfig.test.json')['compilerOptions']['paths']['lmdb']==['./test/types/lmdb-esm.d.ts']
missing=[p for p in tracked-set.union(*checked.values()) if p.startswith(('scripts/','src/','quarantine/','test/','packages/')) and p.endswith('.js')]
assert not missing,missing
save('checked-files.json',{key:sorted(value) for key,value in checked.items()})
def discover(repo,stage,key):
    path=D/stage/(key+'-discovery.json')
    args=['test'] if key=='full' else ['run','test:'+key]
    sp.run(['npm',*args,'--','--listTests','--json','--outputFile='+str(path)],cwd=repo,check=True)
    return [str(Path(s).relative_to(repo)) for s in load(path)]
def execute(repo,stage,key):
    path=D/stage/(key+'-executed.json')
    sp.run(['npm','run','test:'+key,'--','--json','--outputFile='+str(path)],cwd=repo,check=True)
    result=load(path)
    assert result['success']
    cases=Counter()
    suites=[]
    for suite in result['testResults']:
        src=str(Path(suite['name']).relative_to(repo))
        suites.append(src)
        dst=entries[src]['destinations'][0] if stage=='F' else src
        for case in suite['assertionResults']:
            cases[dst,case['fullName'],case['status']]+=1
    assert cases.total()==result['numTotalTests']
    return sorted(suites),cases
for key,count in [('full',451),('replacement-input',19),('replacement-process-death',4),('native',1)]:
    old,new=discover(F,'F',key),discover(H,'H',key)
    assert len(old)==len(set(old))==count and len(new)==len(set(new))
    assert moved(old)<=set(new)
    if key=='full':
        save('discovery.json',dict(before=old,after=new,added=sorted(set(new)-moved(old))))
        continue
    assert len(new)==count
    names1,a=execute(F,'F',key)
    names2,b=execute(H,'H',key)
    assert names1==sorted(old) and names2==sorted(new)
    save(key+'.json',dict(names=names2,cases=list(b.elements()),missing=list((a-b).elements()),added=list((b-a).elements())))
    assert not a-b,(a-b).most_common(3)
    print(key,count,a.total(),b.total(),flush=True)
