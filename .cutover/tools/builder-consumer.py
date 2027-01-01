"""Run only on the disposable Actions host. Same public Cargo pair, new source."""
import hashlib, json, os, subprocess as sp, sys, tempfile, time
from pathlib import Path

assert os.environ['GITHUB_ACTIONS']=='true' and os.getuid()!=0 and sys.platform=='linux'
head=os.environ['HEAD']
out=Path(os.environ['OUT'])
kit=Path(os.environ['D'])/'kit'
def run(*args):return sp.check_output(args,text=True).strip()
assert run('git','rev-parse','HEAD')==head
if sys.argv[1:] == ['fetch']:
    end=time.monotonic()+3500
    while time.monotonic()<end:
        jobs=json.loads(run('gh','run','list','--workflow','builder-client.yml',
            '--commit',head,'--event','workflow_dispatch','--json','databaseId,headSha,status,conclusion,url'))
        if jobs:
            job,=jobs
            assert job['headSha']==head
            if job['status']=='completed':
                assert job['conclusion']=='success',job
                run('gh','run','download',str(job['databaseId']),'-n','wharfie-builder-'+head,'-D',str(kit))
                (out/'builder-run.json').write_text(json.dumps(job,indent=2))
                sys.exit(0)
        time.sleep(35)
    raise TimeoutError('Missing clean child native candidate')

assert sys.argv[1:]==['prove'] and 'GH_TOKEN' not in os.environ
manifest=json.loads((kit/'builder-candidate.json').read_bytes())
assert manifest['source']==head and manifest['registered']==dict(
    protocol=2,recipe='marginal-intelligence/mi-check-v2',admitUntil=True)
builders=Path.cwd()/'experiments/builders'
sys.path.insert(0,str(builders))
import candidate_proof as proof
import worker
check=proof.checks
source=Path('sdk/rust/apps/src/bin/recurring')
def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def consumer(home,image,network,db,registered):
    assert registered
    app=home/'marginal'
    fixture=builders/'fixtures/marginal'
    for name in ['Cargo.toml','Cargo.lock']:
        assert (app/name).read_bytes()==(fixture/name).read_bytes()
    # The registered layout includes one example asset. Keep the main entry
    # and work function from H, and use the existing module for E0599 injection.
    main=(source/'main.rs').read_text()
    assert main.count('include_str!("wharfie.app.json")')==1 and main.count('fn main() -> ExitCode {')==1
    main=main.replace('include_str!("wharfie.app.json")','include_str!("../crew.example.json")')
    main=main.replace('fn main() -> ExitCode {','mod plan;\nfn main() -> ExitCode {\n    let _ = plan::size();')
    (app/'dispatcher/src/main.rs').write_text(main)
    (app/'dispatcher/crew.example.json').write_bytes((source/'wharfie.app.json').read_bytes())
    check(home,image,network,db,registered)
    rows=[dict(row) for row in db.execute('SELECT submission,attempt,digest,outcome,releases FROM jobs ORDER BY submission')]
    assert [(r['submission'],r['outcome'],r['releases']) for r in rows]==[('broken','compile-error',1),('fixed','success',1)]
    assert rows[0]['digest']!=rows[1]['digest']
    data=dict(head=head,sdk=worker.MI_SDK_REV,recipe=manifest['registered'],kit=digest(kit/'SHA256SUMS'),
        source={str(f):digest(f) for f in source.iterdir()},inputs={str(f.relative_to(app)):digest(f)
          for f in app.rglob('*') if f.is_file() and f.suffix in ['.rs','.toml','.lock','.json'] and 'local' not in f.parts},
        receipts=rows,recoveredBySubmission=True)
    assert len(data['inputs'])==5
    (out/'consumer.json').write_text(json.dumps(data,indent=2))
    print(data)
proof.checks=consumer
with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
    proof.prove(Path(tmp),kit,True)
assert (out/'consumer.json').exists()
