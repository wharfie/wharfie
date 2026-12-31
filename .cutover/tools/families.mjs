// Compare named implementations and review-sensitive call sites in extracted
// modules, independently of the submitted correspondence. Read Git blobs only.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const {parse}=createRequire(resolve('package.json'))('@babel/parser');
const root=fileURLToPath(new URL('../',import.meta.url));
const json=f=>JSON.parse(readFileSync(join(root,f),'utf8'));
const pins=json('tools/runs.json');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:32<<20});
const omitted=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments']);
const hash=node=>createHash('sha256').update(JSON.stringify(node,(k,v)=>omitted.has(k)?undefined:v)).digest('hex');
const old={
  ledger:'src/core/lib/db/tables/execution-ledger.js',
  service:'src/core/runtime/services/systemd-user-service-manager.js',
  operator:'src/core/runtime/operator/execution-ledger-operator.js',
  sea:'scripts/verify-package-sea.js',
};
const where={
  ledger:/^src\/ledger\/(?:execution\/.*|execution-ledger)\.js$/,
  service:/^src\/service\/systemd\/.*\.js$/,
  operator:/^src\/operator\/.*\.js$/,
  sea:/^scripts\/(?:verify-package-sea|packaging\/sea\/(?!breakpoints).*?)\.js$/,
};
function inspect(rev,paths){
  const functions=[],calls=[],surfaces={},methods=[],assertions=[];
  for(const file of paths){
    const source=git('show',rev+':'+file);
    const tree=parse(source,{sourceType:'module',plugins:['importAttributes'],attachComment:false}).program;
    const keys=[];
    function walk(node,scope=[]){
      if(!node?.type)return;
      const name=node.id?.name;
      const site={file,line:node.loc.start.line};
      if(node.type==='ExportNamedDeclaration'){
        if(node.declaration){
          const d=node.declaration;
          if(d.id)keys.push(d.id.name);
          else for(const x of d.declarations)keys.push(x.id.name);
        }else for(const x of node.specifiers)keys.push(x.exported.name);
      }
      if(node.type==='ExportDefaultDeclaration')keys.push('default');
      if(node.type==='FunctionDeclaration' && name){
        functions.push({...site,name,parent:scope.join(' > '),digest:hash(node),end:node.loc.end.line});
        scope=[...scope,name];
      }
      if(node.type==='VariableDeclarator'&&name==='ledger'&&scope.at(-1)==='createExecutionLedger'&&node.init?.type==='ObjectExpression'){
        methods.push(...node.init.properties.map(p=>p.key?.name??'spread'));
      }
      if(node.type==='CallExpression'){
        const callee=source.slice(node.callee.start,node.callee.end);
        if(/^assert(?:\.|$)/.test(callee))assertions.push({digest:hash(node),callee,...site});
        if(/(?:^|\.)(?:transactionWrite|withLocked(?:Activation|Status)|create(?:Control)?DB|classifyWorkflowSignalDelivery|(?:packageAndVerify|verify)RelocatedSea\w+)$/.test(callee)){
          const opts=node.arguments.at(-1);
          const flags=opts?.type==='ObjectExpression'?opts.properties.filter(p=>p.value?.value===true).map(p=>p.key.name):[];
          calls.push({...site,caller:scope.at(-1)??'<root>',callee,flags,digest:hash(node)});
        }
      }
      for(const [k,v] of Object.entries(node))if(!omitted.has(k)){
        if(Array.isArray(v)){for(const child of v)walk(child,scope);}
        else if(v?.type)walk(v,scope);
      }
    }
    walk(tree);
    surfaces[file]=keys.sort();
  }
  return {functions,calls,surfaces,methods,assertions};
}
const [kind,ref]=process.argv.slice(2);
const control=kind==='control';
if(!control)assert(Object.hasOwn(old,kind));
const base=control?pins.pre:pins.verifiedP;
assert.match(base,/^[0-9a-f]{40}$/);
const tip=control?base:git('rev-parse','--verify',(ref??json(`P/${kind}-bundle.json`).tip)+'^{commit}').trim();
assert.equal(git('merge-base',base,tip).trim(),base);
const dir=join(root,'families',tip);
mkdirSync(dir,{recursive:true});
const mf=JSON.parse(git('show',base+':docs/plans/agent-reorg-map.json'));
assert.equal(mf.base,pins.base);
for(const lane of (control?Object.keys(old):[kind])){
  const primary=control?old[lane]:mf.files.find(f=>f.old===old[lane]).destinations[0];
  const before=inspect(base,[primary]);
  const paths=control?[primary]:git('ls-tree','-r','--name-only',tip).split('\n').filter(f=>where[lane].test(f));
  assert(paths.includes(primary));
  const after=control?before:inspect(tip,paths);
  const remaining=new Set(after.functions);
  const changes=before.functions.map(from=>{
    const named=[...remaining].filter(to=>to.name===from.name);
    const exact=named.filter(to=>to.digest===from.digest);
    const choices=exact.length?exact:named;
    if(choices.length!==1)return {from,reason:choices.length?'ambiguous':'removed or renamed',choices};
    const [to]=choices;
    remaining.delete(to);
    return {from,to,reason:exact.length?'same AST':'changed'};
  });
  const names=changes.filter(c=>c.reason!=='same AST').map(c=>c.from.name);
  const exportsLost=before.surfaces[primary].filter(k=>!after.surfaces[primary].includes(k));
  const counts=rows=>Object.fromEntries([...new Set(rows.map(r=>r.callee))].sort().map(k=>[k,rows.filter(r=>r.callee===k).length]));
  const calls=({functions, ...info})=>({...info,counts:counts(info.assertions)});
  const report={lane,base,tip,primary,changes,unpaired:[...remaining],exportsLost,before:calls(before),after:calls(after)};
  writeFileSync(join(dir,lane+'.json'),JSON.stringify(report,null,2)+'\n');
  console.log(lane,changes.length,'declarations;',changes.length-names.length,'identical AST;',names.length,'for review',names.slice(0,20));
  if(exportsLost.length)console.log('Review removed exports',exportsLost);
  if(lane==='ledger'){
    assert.equal(before.methods.length,51);
    assert.equal(before.calls.filter(c=>c.callee==='transactionWrite').length,4);
    assert.equal(before.calls.filter(c=>c.callee==='db.transactionWrite').length,1);
    assert.equal(before.calls.filter(c=>c.callee==='classifyWorkflowSignalDelivery').length,2);
    assert.deepEqual(after.methods,before.methods);
    assert.deepEqual(exportsLost,[]);
    assert.deepEqual(counts(after.calls),counts(before.calls));
  }else if(lane==='service'){
    const opens=after.calls.filter(c=>['createDB','createControlDB'].includes(c.callee));
    assert.equal(opens.length,5);
    assert.equal(opens.filter(c=>c.flags.includes('readOnly')).length,4);
    assert.equal(opens.filter(c=>c.flags.includes('routeWrites')).length,1);
    assert(opens.every(c=>c.file===primary));
    assert.deepEqual(exportsLost,[]);
    assert.deepEqual(counts(after.calls),counts(before.calls));
  }else if(lane==='sea'){
    console.log('SEA assertions',before.assertions.length,after.assertions.length);
    const matrix=d=>d.calls.map(c=>c.callee).filter(name=>name.includes('RelocatedSea'));
    assert.equal(matrix(before).length,8);
    assert.deepEqual(matrix(after).sort(),matrix(before).sort());
    assert.deepEqual(matrix({...after,calls:after.calls.filter(c=>c.file===primary)}).filter(k=>k.endsWith('Matrix')||k.endsWith('Workflow')),matrix(before).filter(k=>k.endsWith('Matrix')||k.endsWith('Workflow')));
  }
}
