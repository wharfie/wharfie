"""Hosted only: consume the exact same-revision full shard as the PR."""
import collections, json, os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ["D"])
base = os.environ["BASE"]
head = os.environ["HEAD"]
mechanical=sys.argv[1:]==['mechanical']
def run(*args):
    return subprocess.check_output(args,text=True).strip()
def api(*args):
    return json.loads(run("gh",*args))
if sys.argv[1:]==['replay']:
    record=json.loads(Path(os.environ['OUT'],'cases.json').read_text())
    job=record['run']['runId']
    assert record['run']['attempt']=='1' and record['head']==head
    fields='headSha,attempt,event,jobs,status,conclusion,url'
    deadline=time.monotonic()+1800
    while time.monotonic()<deadline:
        current=api('run','view',job,'--json',fields)
        assert current['headSha']==head and current['attempt']==1
        if current['status']=='completed':break
        time.sleep(30)
    else:raise RuntimeError('PR still running before independent shard aggregation')
    prior=api('run','view','53024017003','--json',fields)
    assert prior['headSha']==base and prior['conclusion']=='success'
    for stage,r in [('F',prior),('H',current)]:
        (root/stage/'hosted-1.json').write_text(json.dumps(r))
    for name in [f'wharfie-jest-{job}-1-1',f'wharfie-jest-{job}-1-2',f'wharfie-coverage-{job}-1']:
        path=root/'H'/'hosted-1'/name
        run('gh','run','download',job,'--name',name,'--dir',str(path))
    sys.exit()
deadline = time.monotonic()+3600
while not mechanical and time.monotonic() < deadline:
    refs = api("run","list","--workflow","ci.yml","--event","pull_request","--commit",head,"--json","databaseId,status,attempt,headSha")
    if refs:
        item, = refs
        assert item["headSha"]==head
        job = item["databaseId"]
        attempt = item["attempt"]
        name = f"wharfie-jest-{job}-{attempt}-full"
        artifacts = api("api",f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{job}/artifacts?per_page=100")
        if any(a["name"]==name for a in artifacts['artifacts']):
            break
        assert item['status']!='completed', "Full Jest reference missing; review the PR run"
    time.sleep(45)
if not mechanical and time.monotonic()>=deadline:
    raise RuntimeError("No full PR shard available before deadline")
def fetch(stage,job,attempt):
    name=f"wharfie-jest-{job}-{attempt}-full"
    path=root/stage/'hosted-1'/name
    run("gh","run","download",str(job),"--name",name,"--dir",str(path))
    data=json.loads((path/'manifest.json').read_text())
    assert data["shard"]=="full"
    assert data["run"]["runId"]==str(job) and data["run"]["attempt"]==str(attempt)
    return data
before=fetch("F",53024017003,1)
assert before["run"]["sha"]==base
if mechanical:
    after=json.loads((root/'M/hosted-1/M-full/manifest.json').read_text())
    head=run('git','rev-parse','HEAD')
    assert head==after['run']['sha']==json.loads((root/'tools/runs.json').read_text())['verifiedM']
    merge={'sha':None}
else:
    after=fetch("H",job,attempt)
    merge=api("api",f"repos/{os.environ['GITHUB_REPOSITORY']}/git/commits/{after['run']['sha']}")
    assert [x["sha"] for x in merge["parents"]]==[base,head]
    assert merge["tree"]["sha"]==os.environ["EXPECTED_TREE"]
mf=json.loads(Path("docs/plans/agent-reorg-map.json").read_text())
by_path={r["old"]:r for r in mf["files"]}
def inventory(data,reference):
    tally=collections.Counter()
    for suite in data["suites"]:
        src=str(Path(suite["name"]).relative_to(data["root"]))
        if reference:
            row=by_path[src]
            moved={i["oldFullName"]:i["destination"] for i in row.get("caseMappings",[])}
        for case in suite["assertionResults"]:
            name=case["fullName"]
            dst=src
            if reference:
                dst=moved[name] if len(row["destinations"])>1 else row["destinations"][0]
                assert dst in row["destinations"]
                if src=="test/runtime/lib/node-sea-bundle.test.js":
                    name=name.replace("src/core/lib/node-sea.js","src/host/node-sea.js",1)
                elif src=="test/runtime/activity-log-sink.test.js":
                    name=name.replace(src,dst)
            tally[dst,name,case["status"]]+=1
    return tally
old=inventory(before,True)
new=inventory(after,False)
missing=list((old-new).elements())
added=list((new-old).elements())
receipt=dict(base=base,head=head,merge=merge["sha"],run=after["run"],old=old.total(),new=new.total(),missing=missing,added=added)
Path(os.environ["OUT"],"cases.json").write_text(json.dumps(receipt,indent=2))
print("Cases",old.total(),"to",new.total(),"missing",len(missing),"added",len(added))
assert old.total()==11787 and not missing,missing[:3]
if mechanical:assert len(added)==36
