// Compare the edge repair to its immediate parent so the approved observer
// change cannot mask edits to a function being moved out of a higher layer.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const {parse}=createRequire(resolve('package.json'))('@babel/parser');
const load=f=>JSON.parse(readFileSync(new URL(f,import.meta.url),'utf8'));
const pins=load('./runs.json');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:8<<20}).trimEnd();
const before=git('rev-parse','HEAD^'),after=git('rev-parse','HEAD');
assert.equal(git('status','--porcelain'),'');
assert.equal(after,load('../P/env.json').sha);
assert.equal(git('rev-parse',before+'^'),pins.verifiedM);
assert.deepEqual(git('diff','--name-only',pins.verifiedM,before).split('\n'),[
  'docs/agents/service.md','docs/guides/cli-reference.md',
  'src/service/resident-schedule-observer.js','test/service/resident-schedule-observer.test.js',
]);
const mf=JSON.parse(git('show',after+':docs/plans/agent-reorg-map.json'));
assert.equal(mf.base,pins.base);
const moves=new Map(),types=new Map();
const comments=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments']);
const code=v=>JSON.stringify(v,(k,v)=>comments.has(k)?undefined:v);
const declarations=['ManifestScheduleBinding','ManifestActivityExecution','PreparedApplicationRevision','CoordinatorQuiescenceBarrierSnapshot'];
for(const {old,destination,symbols} of mf.symbolMoves){
  const [origin]=mf.files.find(f=>f.old===old).destinations;
  for(const name of symbols){
    if(declarations.includes(name)){
      types.set(name,[origin,destination]);
    }else{
      assert(!moves.has(`${origin}:${name}`));
      moves.set(`${origin}:${name}`,destination);
    }
  }
}
assert.equal(types.size,4);
const files=git('diff','--no-renames','--name-only',before,after,'--','src').split('\n');
const added=new Set(git('diff','--no-renames','--name-only','--diff-filter=A',before,after,'--','src').split('\n'));
assert.equal(added.size,7);
assert.equal(git('diff','--name-only','--diff-filter=D',before,after,'--','src'),'');
function inventory(sha,paths){
  const bindings=new Map(),surfaces=new Map(),rest=new Map();
  for(const f of paths){
    const body=parse(git('show',sha+':'+f),{sourceType:'module',plugins:['importAttributes'],attachComment:false}).program.body;
    const keys=[],extra=[];
    for(const node of body){
      if(node.type==='ImportDeclaration')continue;
      const named=node.type==='ExportNamedDeclaration';
      if(named&&!node.declaration){
        for(const s of node.specifiers)keys.push(s.exported.name);
        continue;
      }
      const n=named?node.declaration:node;
      if(n.type==='VariableDeclaration'||n.type==='FunctionDeclaration'||n.type==='ClassDeclaration'){
        const name=n.type==='VariableDeclaration'&&n.declarations.length===1?n.declarations[0].id?.name:n.id?.name;
        if(name){
          assert(!bindings.has(f+':'+name));
          bindings.set(f+':'+name,n);
          if(named)keys.push(name);
          continue;
        }
      }
      extra.push(code(n));
    }
    surfaces.set(f,keys.sort());
    if(extra.length)rest.set(f,extra);
  }
  return {bindings,surfaces,rest};
}
const left=inventory(before,files.filter(f=>!added.has(f))),right=inventory(after,files);
assert.deepEqual(right.rest,left.rest);
for(const [file,keys] of left.surfaces){
  if(file==='src/service/local-owner-command.js')keys.push('EXECUTION_LEDGER_CANCEL_OWNER_COMMAND');
  assert.deepEqual(right.surfaces.get(file),keys.sort(),file);
}
const ownerKey='src/operator/coordinator-authority-command.js:takeoverCoordinatorAuthority';
const newKey='src/ledger/coordinator-authority-documents.js:createCoordinatorAuthorityTakeoverReceipt';
const builder=right.bindings.get(newKey);
assert.equal(builder.body.body.length,1);
assert.equal(builder.params.length,1);
assert.equal(builder.params[0].type,'ObjectPattern');
const returns=right.bindings.get(ownerKey).body.body;
const call=returns.at(-1);
assert.equal(call.type,'ReturnStatement');
assert.equal(call.argument.callee.name,'createCoordinatorAuthorityTakeoverReceipt');
assert.equal(call.argument.arguments.length,1);
assert.equal(call.argument.arguments[0].type,'ObjectExpression');
for(const obj of [call.argument.arguments[0],builder.params[0]]){
  assert.deepEqual(obj.properties.map(p=>[p.key.name,p.value.name,p.shorthand]),
    ['appId','observedAuthority','releaseRequestId','transitions'].map(n=>[n,n,true]));
}
// Inline just the extracted return statement. The lock, takeover, release
// and receipt checks, and the ordering of all previous operations must match.
returns[returns.length-1]=builder.body.body[0];
right.bindings.delete(newKey);
const relocated=[];
for(const [key,original] of left.bindings){
  const [file,name]=key.split(':');
  const dest=moves.get(key)??file;
  const target=dest+':'+name;
  assert.equal(code(right.bindings.get(target))===code(original),true,`${key} → ${target}`);
  right.bindings.delete(target);
  if(file!==dest)relocated.push({file,name,dest});
}
assert.equal(relocated.length,moves.size);
assert.equal(right.bindings.size,0,JSON.stringify([...right.bindings.keys()]));
const receipt={before,after,files:files.length,bindings:left.bindings.size,relocated,types:Object.fromEntries(types),extracted:{from:ownerKey,to:newKey}};
writeFileSync(new URL('../P/edge-proof.json',import.meta.url),JSON.stringify(receipt,null,2)+'\n');
console.log('Verified',receipt.bindings,'top-level definitions,',relocated.length,'moves and the extracted receipt return.');
