// Compare the executable AST of every JS entry F to M. Independently resolve
// old paths to expected output paths; never infer a substitution from the diff.
const fs=require('node:fs'),p=require('node:path').posix,assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process'),{createHash}=require('node:crypto');
const {parse}=require('node:module').createRequire(p.resolve('package.json'))('@babel/parser');
const area=p.dirname(__dirname),before=p.resolve('../wharfie-cutover-baseline');
const read=f=>fs.readFileSync(f,'utf8'),load=f=>JSON.parse(read(f));
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
const sha=cwd=>git(cwd,'rev-parse','HEAD');
const mf=load('docs/plans/agent-reorg-map.json'),pins=load(p.join(__dirname,'runs.json'));
assert.equal(mf.base,pins.base);
assert.equal(sha(before),mf.base);
assert.equal(git(before,'status','--porcelain'),'');
const projected=process.argv[2]==='--preview';
const proposed=projected?load(0):null;
if(!projected){
  assert.equal(git('.','status','--porcelain'),'');
  assert.equal(sha('.'),pins.verifiedM);
  assert.equal(git('.','rev-parse','HEAD~3'),pins.pre);
  assert.equal(git('.','rev-parse','HEAD^'+'^{tree}'),read(p.join(area,'M/reproduced.tree')).trim());
  assert.equal(git('.','diff','--name-only','HEAD^','HEAD','--','src','quarantine','bin','packages','package.json'),'');
  assert.equal(read('docs/plans/agent-reorg-map.json'),read(p.join(area,'M/agent-reorg-map.json')));
}
const move=new Map(mf.files.filter(f=>f.destinations.length).map(f=>[f.old,f.destinations[0]]));
assert.equal(new Set(move.values()).size,move.size);
const hash=s=>createHash('sha256').update(s).digest('hex');
const P=path=>parse(path,{sourceType:'unambiguous',plugins:['importAttributes'],attachComment:false}).program;
const omit=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments']);
const stringify=node=>JSON.stringify(node,(k,v)=>omit.has(k)?undefined:v);
const results=[],specials=[],mismatches=[];
function translated(ast,old,dest) {
  const relative=to=>{
    const part=p.relative(p.dirname(dest),to);
    return part.startsWith('.')?part:`./${part}`;
  };
  let rewrites=0;
  function literal(node,to) {
    assert.equal(node.type,'StringLiteral');
    if (node.value!==to)rewrites++;
    node.value=to;
  }
  function pathReference(node) {
    if(node?.type!=='StringLiteral'||!/^\.{1,2}\//.test(node.value))return;
    const source=p.join(p.dirname(old),node.value);
    const next=move.get(source);
    assert(next,`${old}: unresolved ${node.value}`);
    literal(node,relative(next));
  }
  function visit(n) {
    if(!n||typeof n!=='object')return;
    if(n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration'||n.type==='ExportAllDeclaration')pathReference(n.source);
    if(n.type==='CallExpression' || n.type==='NewExpression') {
      const c=n.callee, a=n.arguments;
      if(c.type==='Import'||c.name==='require'||c.name==='URL'||(c.object?.name==='require'&&c.property?.name==='resolve'))pathReference(a[0]);
      if(old==='src/core/lib/esbuild.js'&&c.object?.name==='path'&&c.property?.name==='join'&&a[0]?.value==='src') {
        assert(a.every(arg=>arg.type==='StringLiteral'));
        const suffix=p.join(...a.map(s=>s.value));
        assert.equal(suffix,'src/core/runtime/aws-provider-module.js');
        n.arguments=move.get(suffix).split('/').map(value=>({type:'StringLiteral',value}));
        specials.push(suffix);
      }
      if(old==='src/core/resources/builds/actor-system.js'&&c.object?.name==='path'&&c.property?.name==='resolve'&&a[0]?.name==='actorSystemDir') {
        const end=a.findIndex((x,i)=>i>0&&x.type!=='StringLiteral');
        const prefix=a.slice(1,end<0?a.length:end).map(x=>x.value);
        const orig=p.join(p.dirname(old),...prefix);
        const mapped=end<0?move.get(orig):p.dirname(move.get(p.join(orig,'index.js')));
        if(end>=0)assert.equal(mapped,p.dirname(move.get(p.join(orig,'with-mcp.js'))));
        assert(mapped);
        n.arguments=[a[0],{type:'StringLiteral',value:relative(mapped)},...(end<0?[]:a.slice(end))];
        specials.push(orig);
      }
    }
    if(n.type==='VariableDeclarator') {
      if(old==='src/app.js'&&['SOURCE_APP_LOADER_PATH','SOURCE_REVISION_COMPILER_PATH'].includes(n.id.name))pathReference(n.init);
      if(old==='src/cli/app/compile-application-revision.js'&&n.id.name==='RUNTIME_DOCUMENTATION_PATHS') {
        const arr=n.init.arguments[0].elements;
        assert.deepEqual(arr.map(s=>s.value),['src/README.md','src/cli/README.md','src/core/README.md']);
        specials.push(arr.pop().value);
      }
    }
    if(old==='src/cli/app/native-adapters.js'&&n.type==='StringLiteral'&&n.value==='../../core/lib/code-execution'){
      specials.push(n.value);
      literal(n,relative(p.dirname(move.get('src/core/lib/code-execution/worker.js'))));
    }
    for(const [k,v] of Object.entries(n))if(!omit.has(k))visit(v);
  }
  visit(ast);
  return rewrites;
}
for(const [old,dest] of move){
  if(!(old.startsWith('src/')&&old.endsWith('.js'))&&old!=='bin/wharfie')continue;
  const f=read(p.join(before,old)),h=projected?proposed[dest]:read(dest);
  assert(h,dest);
  const ast=P(f);
  const rewrites=translated(ast,old,dest);
  const expected=stringify(ast),actual=stringify(P(h));
  if(actual!==expected){
    let i=0;
    while(actual[i]===expected[i])i++;
    mismatches.push([old,dest,expected.slice(i-55,i+110),actual.slice(i-55,i+110)]);
  }
  results.push({old,dest,changed:f!==h,rewrites,expected:hash(expected),actual:hash(actual)});
}
console.log({projected,entries:results.length,changed:results.filter(x=>x.changed).length,rewrites:results.reduce((s,x)=>s+x.rewrites,0),specials,mismatches:mismatches.length});
assert.equal(results.length,426);
assert.equal(specials.length,9);
if(mismatches.length) {
  console.error(mismatches.slice(0,8));
  process.exitCode=1;
} else if(!projected) {
  fs.writeFileSync(p.join(area,'M/mechanical.json'),JSON.stringify({sha:sha('.'),base:sha(before),results,specials},null,2)+'\n');
}
