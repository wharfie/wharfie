// Compare the locally staged site, public deep links and guide identities.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve,join} from 'node:path';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const label=process.argv[2],area=fileURLToPath(new URL('../',import.meta.url)),out=join(area,label);
assert(['F','H'].includes(label));
const root=label==='F'?resolve('../wharfie-cutover-baseline'):process.cwd();
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:4<<20}).trimEnd();
const read=f=>readFileSync(f,'utf8');
const env=JSON.parse(read(join(out,'env.json')));
const check=()=>{
  assert.equal(git('rev-parse','HEAD'),env.sha);
  assert.equal(git('rev-parse','HEAD^{tree}'),env.tree);
  assert.equal(git('status','--porcelain'),'');
};
check();
const {links}=await import(pathToFileURL(resolve('scripts/layout/paths.js')));
const files=new Map(git('ls-files','-z').split('\0').filter(Boolean).map(f=>[f,f.endsWith('.md')?read(join(root,f)):'']));
const issues=[];
const anchors=links(files,(file,line,rule,target)=>issues.push({file,line,rule,target}));
const scope=/^(?:docs\/guides\/.*\.md|(?:src\/(?:cli\/)?|docs\/)?README\.md)$/;
assert.deepEqual(issues.filter(i=>scope.test(i.file)),[]);
const ids=Object.fromEntries([...anchors].filter(([f])=>scope.test(f)).map(([f,set])=>[f,[...set].sort()]));
for(const f of ['docs/guides/cli-reference.md','docs/guides/rust-operations.md','docs/guides/rust-applications.md','src/cli/README.md'])assert(ids[f]?.length);
const dir=join(out,'docs-bundle');
if(!existsSync(dir)){
  execFileSync(process.execPath,['scripts/prepare-docs-site.js','--output-dir',dir],{cwd:root});
}
const {git:source,...site}=JSON.parse(read(join(dir,'manifest.json')));
assert.deepEqual(source,{commit:env.sha,dirty:false});
for(const {name,sha256,size} of site.files){
  const file=readFileSync(join(dir,name));
  assert.equal(file.length,size);
  assert.equal(createHash('sha256').update(file).digest('hex'),sha256);
}
const code=JSON.parse(read(join(dir,'hosting.template.json'))).Resources.DocsRoutes.Properties.FunctionCode['Fn::Join'];
assert.deepEqual(code[1][1],{Ref:'ContentSha256'});
const handler=runInNewContext(code[1].map(f=>typeof f==='string'?f:site.contentSha256).join(code[0])+'\nhandler');
const redirects={};
for(const [url,guide] of Object.entries({install:'installation',quickstart:'recipient-preview','project-structure':'application-structure'})){
  const file=`docs/guides/${guide}.md`;
  assert(ids[file]?.length);
  for(const suffix of ['','/','.html'])for(const method of ['GET','HEAD']){
    const uri=`/${url}${suffix}`;
    const result=handler({request:{method,uri,querystring:{}}});
    assert.equal(result.statusCode,302);
    assert.equal(result.headers.location.value,`https://github.com/wharfie/wharfie/blob/master/${file}`);
    redirects[method+' '+uri]=result.headers.location.value;
  }
}
if(label==='H'){
  const before=JSON.parse(read(join(area,'F/guides.json')));
  assert.equal(before.sha,JSON.parse(read(join(area,'tools/runs.json'))).base);
  assert.deepEqual(redirects,before.redirects);
  assert.deepEqual(site,before.site);
  const missing=Object.entries(before.ids).flatMap(([file,anchors])=>anchors.filter(id=>!ids[file]?.includes(id)).map(id=>file+'#'+id));
  assert.deepEqual(missing,[]);
  for(const leaf of ['cli/signals','cli/service','cli/deployment-status','rust/settings','rust/triggers','rust/mcp','rust/health','rust/upgrade'])assert(ids[`docs/guides/${leaf}.md`]?.length,leaf);
}
check();
writeFileSync(join(out,'guides.json'),JSON.stringify({sha:env.sha,tree:env.tree,ids,redirects,site},null,2)+'\n');
console.log(label,env.sha,Object.keys(ids).length,'pages,',Object.values(ids).flat().length,'anchors,',Object.keys(redirects).length,'redirects,',site.files.length,'local staged files');
