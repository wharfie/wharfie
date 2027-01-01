// Check the actual Git snapshot and the provider-copy probe on disposable
// extracted packages, including two negative controls of the resolver.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {resolve,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const area=fileURLToPath(new URL('../',import.meta.url));
const stage=process.argv[2];
assert(['pre','M','H'].includes(stage));
const out=join(area,stage==='pre'?'F':stage);
const json=f=>JSON.parse(readFileSync(f,'utf8'));
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:16<<20}).trim();
const sha=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
const env=json(join(out,'env.json'));
const pins=json(join(area,'tools/runs.json'));
const pre=stage==='pre';
assert.equal(git('status','--porcelain'),'');
assert.equal(sha,pre?pins.pre:env.sha);
assert.equal(tree,pre?pins.preTree:env.tree);
const load=f=>pathToFileURL(resolve(f)).href;
const {createAwsRetainedStorageHostPreflightSeaSourceSnapshot:create}=await import(load('scripts/aws-host-retained-storage-host-preflight-sea-source.js'));
const rows=git('ls-tree','-rl',sha).split('\n');
const sizes=rows.map(r=>Number(r.split(/\s+/)[3]));
const stats={files:sizes.length,max:Math.max(...sizes),expanded:sizes.reduce((a,b)=>a+b,0)};
assert(stats.max<=2*1024**2&&stats.expanded<=36*1024**2);
const archive=execFileSync('git',['-c','core.attributesFile=/dev/null','-c','tar.umask=0022','archive','--format=tar',sha],{maxBuffer:40*1024**2});
const snapshot=await create({sourceCommit:sha});
try{
  assert.equal(snapshot.sourceCommit,sha);
  assert.equal(snapshot.archive.size,archive.length);
  assert.equal(snapshot.archive.byteDigest.value,createHash('sha256').update(archive).digest('base64url'));
  const mf=json(stage==='H'?process.env.FINAL_MAP:'docs/plans/agent-reorg-map.json');
  for(const file of ['lib/node-sea','runtime/canonical-order','runtime/content-id','runtime/json-value','runtime/manifest-security']){
    const old=`src/core/${file}.js`,record=mf.files.find(f=>f.old===old);
    const current=pre?old:record.destinations[0];
    assert.deepEqual(readFileSync(join(snapshot.root,current)),readFileSync(current),current);
  }
}finally{await snapshot.close()}
assert(!existsSync(snapshot.root));
console.log('archive',sha,snapshot.archive.size,stats);
const script=load('scripts/verify-provider-boundary.js');
const hook=registerHooks({load(url,context,next){
  if(url!==script)return next(url,context);
  const text=readFileSync(new URL(url),'utf8');
  const split=text.split('const graphInputCounts = await verifyProviderFreeGraphs();');
  assert.equal(split.length,2);
  return {format:'module',source:split[0]+'\nexport {verifyGeneratedEntryBoundary};\n',shortCircuit:true};
}});
const {verifyGeneratedEntryBoundary:check}=await import(script);
hook.deregister();
const results=[];
const [pack]=json(join(out,'core.json'));
for(const kind of ['original','cwd','external']){
  const root=mkdtempSync(join(out,'probe-'));
  try{
    execFileSync('tar',['-xzf',join(out,pack.filename),'-C',root]);
    const core=join(root,'package');
    const wrapper=join(core,pre?'src/core/lib/esbuild.js':'src/packaging/bundle/esbuild.js');
    const old=readFileSync(wrapper,'utf8');
    if(kind!=='original'){
      const changed=kind==='cwd'?old.replace("path.resolve(resolutionBase || '', args.path)",'path.resolve(args.path)'):old.replace('return { path: canonicalProviderLoaderPath };',`return candidate !== canonicalProviderLoaderPath ? {path: candidate,external: true} : {path: canonicalProviderLoaderPath};`);
      assert.notEqual(old,changed);
      writeFileSync(wrapper,changed);
    }
    try{
      await check(core,root);
      results.push({kind,ok:true});
    }catch(e){
      if(kind==='original')throw e;
      assert.equal(e.code,'ERR_ASSERTION');
      results.push({kind,ok:false,error:e.message.slice(0,280)});
    }
  }finally{rmSync(root,{recursive:true,force:true})}
}
console.log(results);
assert.deepEqual(results.map(r=>r.ok),[true,false,false]);
assert.equal(git('status','--porcelain'),'');
assert.equal(git('rev-parse','HEAD'),sha);
writeFileSync(join(out,'pack-controls-'+stage+'.json'),JSON.stringify({sha,tree,stats,archive:snapshot.archive,pack:pack.integrity,results},null,2)+'\n');
