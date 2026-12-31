const fs=require('fs'),cp=require('child_process'),p=require('path').posix,assert=require('assert/strict');
const project=require('module').createRequire(p.join(process.cwd(),'package.json'));
const es=project('esbuild'),parser=project('@babel/parser');
const root=p.dirname(__dirname), label=process.argv[2];
const mf=JSON.parse(fs.readFileSync(process.argv[3]||'docs/plans/agent-reorg-map.json'));
const move=new Map(mf.files.map(row=>[row.old,row.destinations[0]]));
const dest=f=>label==='F'?f:move.get(f)||f;
const excluded=new Set(mf.files.filter(f=>f.disposition==='quarantine').map(f=>dest(f.old)));
const git=(...a)=>cp.execFileSync('git',a,{encoding:'utf8'}).trimEnd();
const files=new Set(git('ls-files').split('\n'));
const edges=[],dynamic=[],callers=[],reverse=[],hidden=[];
for(const f of files){
  if(!/^(src|quarantine|test|scripts|sdk|experiments|packages)\/.*\.[mc]?js$/.test(f)&&f!=='bin/wharfie')continue;
  const body=fs.readFileSync(f,'utf8');
  const prod=/^(src|quarantine)\//.test(f);
  const add=(target,type,line)=>{
    if(!target?.startsWith('.'))return;
    const file=p.normalize(p.join(p.dirname(f),target.split(/[?#]/)[0]));
    if(files.has(file)){
      if(prod)edges.push([f,file,type]);
      if(excluded.has(file)&&!excluded.has(f))callers.push([f,file,type]);
    }else if(prod&&!file.endsWith('/batch/types.js'))hidden.push([f,line,target]);
  };
  function walk(n){
    if(!n||typeof n!=='object')return;
    if(n.source?.type==='StringLiteral')add(n.source.value,'import',n.loc.start.line);
    if(n.type==='CallExpression'&&(n.callee.type==='Import'||n.callee.name==='require'||n.callee.object?.name==='require'&&n.callee.property?.name==='resolve')){
      if(n.arguments[0]?.type==='StringLiteral')add(n.arguments[0].value,'load',n.loc.start.line);
      else if(prod)dynamic.push([f,n.loc.start.line,body.slice(n.start,n.end).slice(0,90)]);
    }
    if(n.type==='NewExpression'&&n.callee.name==='URL'&&n.arguments[0]?.type==='StringLiteral')add(n.arguments[0].value,'url',n.loc.start.line);
    for(const [key,value] of Object.entries(n))if(!['loc','comments','extra','leadingComments','trailingComments','innerComments'].includes(key))walk(value);
  }
  const ast=parser.parse(body,{sourceType:'unambiguous',plugins:['importAttributes'],allowReturnOutsideFunction:true});
  walk(ast.program);
  for(const c of ast.comments)for(const m of c.value.matchAll(/import\(['"](\.[^'"]+)['"]\)/g))add(m[1],'type',c.loc.start.line);
}
console.log({edges:edges.length,dynamic:dynamic.length,callers:new Set(callers.map(c=>c[0])).size,hidden:hidden.slice(0,6)});
assert.equal(hidden.length,0);
assert.deepEqual(callers.filter(([f,t])=>!f.startsWith('test/')||/\/(?:typedefs|promises)\.js$/.test(t)),[]);
const graphs={};
for(const f of ['src/cli/entry.js','src/core/resources/builds/actor-system-cli/index.js','src/core/resources/builds/actor-system-cli/with-mcp.js','src/core/runtime/services/ledger-service-command.js','src/app.js','src/single-node-deployment.js']){
  const b=es.buildSync({entryPoints:[dest(f)],bundle:true,platform:'node',format:'esm',metafile:true,write:false,logLevel:'silent',loader:{'.worker.js':'text'},external:['esbuild','node-gyp/bin/node-gyp.js','lmdb']});
  const inputs=Object.keys(b.metafile.inputs).sort();
  assert.deepEqual(inputs.filter(s=>excluded.has(s)||/^quarantine\/|node_modules\/(@aws-sdk|@smithy)\//.test(s)),[]);
  if(f.includes('actor-system-cli'))assert.equal(inputs.some(s=>s.includes('@modelcontextprotocol/')),f.includes('with-mcp'));
  graphs[f]={inputs,hash:require('crypto').createHash('sha256').update(b.outputFiles[0].contents).digest('hex')};
  console.log(dest(f),inputs.length);
}
fs.writeFileSync(`${root}/${label}/graphs.json`,JSON.stringify({sha:git('rev-parse','HEAD'),tree:git('rev-parse','HEAD^{tree}'),edges,dynamic,callers,graphs},null,2));
if(label==='M'){
  const base=JSON.parse(fs.readFileSync(`${root}/F/graphs.json`));
  const translate=list=>list.map(([a,b,t])=>[dest(a),dest(b),t]).sort();
  assert.deepEqual(edges.sort(),translate(base.edges));
  const deferred=list=>list.map(([file,,expr])=>[dest(file),expr]).sort();
  assert.deepEqual(deferred(dynamic),deferred(base.dynamic));
  assert.deepEqual(callers.sort(),translate(base.callers));
  for(const [key,{inputs}] of Object.entries(graphs))assert.deepEqual(inputs,base.graphs[key].inputs.map(dest).sort());
}
