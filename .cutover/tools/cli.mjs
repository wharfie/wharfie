import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
const label=process.argv[2], evidence=fileURLToPath(new URL('../',import.meta.url));
const temp=mkdtempSync(join(evidence,label,'cli-'));
const root=process.cwd();
const capture=(command)=>({
  name:command.name(),aliases:command.aliases(),description:command.description(),usage:command.usage(),
  help:command.helpInformation(),options:command.options.map(o=>[o.flags,o.mandatory,o.hidden,o.description,o.defaultValue]),
  commands:command.commands.map(capture)
});
const snapshot={};
let count=0;
try{
  process.env.HOME=temp;
  for(const [name,file] of Object.entries({source:'src/cli/entry.js',packaged:label==='F'?'src/core/resources/builds/actor-system-cli/index.js':'src/cli/packaged/index.js'})){
    const {createProgram}=await import(pathToFileURL(resolve(file)));
    const a=createProgram(),b=createProgram();
    assert.notEqual(a,b);
    assert.deepEqual(capture(a),capture(b));
    snapshot[name]=capture(a);
    const commands=(c)=>1+c.commands.reduce((n,x)=>n+commands(x),0);
    console.log(name,commands(a),'commands');
  }
  snapshot.cases=[];
  for(const args of [['--version'],['ops','bad-command'],['ops','signal','--help'],['ops','start','--help'],['ops','logs','--json'],['ops','output','--json'],['ops','logs','--unknown-flag'],['ops','run','--help'],['app','package','--help']]){
    const child=spawnSync(process.execPath,[resolve('bin/wharfie'),...args],{encoding:'utf8',cwd:temp,input:'',timeout:30000,env:{HOME:temp,PATH:process.env.PATH,TMPDIR:temp,TZ:'UTC',NO_COLOR:'1'}});
    assert(!child.error);
    const norm=s=>s.replaceAll(temp,'$TEMP').replaceAll(root,'$ROOT');
    snapshot.cases.push([args,child.status,child.signal,norm(child.stdout),norm(child.stderr)]);
  }
  const data=JSON.stringify(snapshot,null,2);
  if(label==='F')writeFileSync(join(evidence,label,'cli.json'),data);
  else {
    const baseline=resolve(root,'../wharfie-cutover-baseline');
    const reference=readFileSync(join(evidence,'F','cli.json'),'utf8');
    writeFileSync(join(evidence,label,'cli-checkout.json'),data);
    const ops=snapshot.source.commands.find(c=>c.name==='ops');
    const defaults=ops.commands.filter(c=>c.options.some(([flag,,,,v])=>flag==='--dir <dir>'&&v===root));
    assert.deepEqual(defaults.map(c=>c.name),['run','start','submit','worker']);
    for(const c of defaults){
      assert.equal(c.help.split(JSON.stringify(root)).length,2);
      const dir=c.options.find(([flag])=>flag==='--dir <dir>');
      assert.equal(dir[4],root);
      dir[4]=baseline;
      c.help=c.help.replace(JSON.stringify(root),JSON.stringify(baseline));
    }
    const compared=JSON.stringify(snapshot,null,2);
    assert.equal(compared===reference,true,'CLI transcript changed beyond the four cwd defaults');
    writeFileSync(join(evidence,label,'cli.json'),compared);
  }
}finally{
  rmSync(temp,{force:true,recursive:true});
}
