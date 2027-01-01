"""Hosted only: consume the exact same-revision full shard as the PR."""
import collections, json, os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ["D"])
base = os.environ["BASE"]
head = os.environ["HEAD"]
baseline_job='53033809117'
mechanical=sys.argv[1:]==['mechanical']
def run(*args):
    return subprocess.check_output(args,text=True).strip()
def api(*args):
    return json.loads(run("gh",*args))
if sys.argv[1:]==['replay']:
    record=json.loads(Path(os.environ['OUT'],'cases.json').read_text())
    job=record['run']['runId']
    assert record['head']==head
    fields='headSha,attempt,event,jobs,status,conclusion,url'
    deadline=time.monotonic()+1800
    while time.monotonic()<deadline:
        current=api('run','view',job,'--json',fields)
        assert current['headSha']==head and str(current['attempt'])==record['run']['attempt']
        if current['status']=='completed':break
        time.sleep(30)
    else:raise RuntimeError('PR still running before independent shard aggregation')
    prior=api('run','view',baseline_job,'--json',fields)
    assert prior['headSha']==base and prior['conclusion']=='success'
    assert str(prior['attempt'])==record['baselineRun']['attempt']
    for stage,r in [('F',prior),('H',current)]:
        assert len(r['jobs'])==23 and r['conclusion']=='success'
        (root/stage/'hosted.json').write_text(json.dumps(r))
        rid=baseline_job if stage=='F' else job
        key=f"{rid}-{r['attempt']}"
        for name in [f'wharfie-jest-{key}-1',f'wharfie-jest-{key}-2',f'wharfie-coverage-{key}']:
            path=root/stage/f"hosted-{r['attempt']}"/name
            run('gh','run','download',rid,'--name',name,'--dir',str(path))
    sys.exit()
deadline = time.monotonic()+3600
while time.monotonic() < deadline:
    refs = api("run","list","--workflow","ci.yml","--event","pull_request","--commit",head,"--json","databaseId,status,attempt,headSha")
    if refs:
        item, = refs
        assert item["headSha"]==head
        job = item["databaseId"]
        attempt = item["attempt"]
        assert attempt>=1
        name = f"wharfie-jest-{job}-{attempt}-full"
        artifacts = api("api",f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{job}/artifacts?per_page=100")
        if any(a["name"]==name for a in artifacts['artifacts']):
            break
        assert item['status']!='completed', "Full Jest reference missing; review the PR run"
    time.sleep(45)
if time.monotonic()>=deadline:
    raise RuntimeError("No full PR shard available before deadline")
def fetch(stage,job,attempt):
    name=f"wharfie-jest-{job}-{attempt}-full"
    path=root/stage/f'hosted-{attempt}'/name
    run("gh","run","download",str(job),"--name",name,"--dir",str(path))
    data=json.loads((path/'manifest.json').read_text())
    assert data["shard"]=="full"
    assert data["run"]["runId"]==str(job) and data["run"]["attempt"]==str(attempt)
    return data
while time.monotonic()<deadline:
    prior=api('run','view',baseline_job,'--json','headSha,attempt,event,status,conclusion')
    assert prior['headSha']==base and prior['attempt']>=1 and prior['event']=='workflow_dispatch'
    if prior['status']=='completed':
        assert prior['conclusion']=='success',prior
        break
    time.sleep(45)
else:raise TimeoutError('No completed baseline reference')
before=fetch("F",baseline_job,prior['attempt'])
assert before["run"]["sha"]==base
final=fetch("H",job,attempt)
candidate=head
merge=api("api",f"repos/{os.environ['GITHUB_REPOSITORY']}/git/commits/{final['run']['sha']}")
assert [x["sha"] for x in merge["parents"]]==[base,candidate]
assert merge["tree"]["sha"]==os.environ["EXPECTED_TREE"]
if mechanical:
    after=json.loads((root/'M/hosted-1/M-full/manifest.json').read_text())
    head=run('git','rev-parse','HEAD')
    assert head==after['run']['sha']==json.loads((root/'tools/runs.json').read_text())['verifiedM']
else:
    after=final
final_map=json.loads(Path(os.environ['FINAL_MAP']).read_text())
assert final_map['base']==base
mf=json.loads(Path("docs/plans/agent-reorg-map.json").read_text()) if mechanical else final_map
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
receipt=dict(base=base,baselineRun=before['run'],head=head,merge=None if mechanical else merge["sha"],run=after["run"],old=old.total(),new=new.total(),missing=missing,added=added)
if mechanical:
    # One of the 36 additions tests only the migration verifier. Require
    # its exact passing result outside H, never substitute for a frozen case.
    extra=json.loads(Path(os.environ['OUT'],'map-regression.json').read_text())
    assert extra['success'] and extra['numPassedTests']==extra['numTotalTests']==1
    suite,=extra['testResults']
    test,=suite['assertionResults']
    path=str(Path(suite['name']).relative_to(root/'tools/verification'))
    relocated=(path,test['fullName'],test['status'])
    assert relocated==('test/scripts/check-layout.test.js','checkout references requires every input to opt into a real many-to-one merge in the index','passed')
    assert added.count(relocated)==1 and not old[relocated]
    by_path={r['old']:r for r in final_map['files']}
    translated=inventory(before,True)+collections.Counter(added)
    actual=inventory(final,False)
    assert not actual[relocated]
    combined=actual+collections.Counter([relocated])
    receipt['onFinal']=dict(head=candidate,merge=merge['sha'],run=final['run'],
        expected=translated.total(),observed=actual.total(),external=[relocated],
        missing=list((translated-combined).elements()),added=list((actual-translated).elements()))
Path(os.environ["OUT"],"cases.json").write_text(json.dumps(receipt,indent=2))
print("Cases",old.total(),"to",new.total(),"missing",len(missing),"added",len(added))
assert old.total()==11787 and not missing,missing[:3]
if mechanical:
    assert len(added)==36 and translated.total()==new.total()
    assert not receipt['onFinal']['missing'],receipt['onFinal']['missing'][:3]
