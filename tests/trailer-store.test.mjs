import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createTrailerStore } from "../trailer-store.mjs";

test("trailers publish privately and transfer atomically across machines",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"trailer-store-"));
  const objects=new Map(),requests=[];
  let bucket=false,failPart=false;
  const server=createServer(async(req,res)=>{
    const key=req.url.replace("/storage/v1/object/mpg-trailers/","");
    requests.push(`${req.method} ${req.url}`);
    if(req.url==="/storage/v1/bucket"&&req.method==="GET"){res.end(JSON.stringify(bucket?[{id:"mpg-trailers",public:false}]:[]));return}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=Buffer.concat(chunks);
    if(req.url==="/storage/v1/bucket"){
      const data=JSON.parse(body);assert.equal(data.public,false);assert.ok(data.file_size_limit>=8*1024*1024);
      bucket=true;res.end("{}");return;
    }
    if(req.method==="POST"){objects.set(key,body);res.end("{}");return}
    if(failPart&&key.endsWith("part-1")){res.writeHead(503);res.end("{}");return}
    if(!objects.has(key)){res.writeHead(404);res.end("{}");return}
    res.end(objects.get(key));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try{
    const store=createTrailerStore({config:{base:`http://127.0.0.1:${server.address().port}/rest/v1`,key:"fixture-key"}});
    const original=Buffer.alloc(8*1024*1024+137,53),source=path.join(dir,"original.mp4"),target=path.join(dir,"peer","trailer.mp4");
    fs.writeFileSync(source,original);
    const storage=await store.publish(173,source);
    assert.equal(objects.size,3,"two chunks and one manifest");
    assert.ok(requests.at(-1).endsWith("manifest.json"),"manifest is published last");
    const video={bytes:original.length,storage};
    const before=requests.length;
    assert.deepEqual(await Promise.all([store.materialize(173,video,target),store.materialize(173,video,target)]),[true,true]);
    assert.equal(requests.slice(before).filter(r=>r.endsWith("manifest.json")).length,1,"parallel players share one transfer");
    assert.deepEqual(fs.readFileSync(target),original);
    fs.unlinkSync(target);failPart=true;
    await assert.rejects(store.materialize(173,video,target),/Video transfer failed/);
    assert.equal(fs.existsSync(target),false,"failed transfer never exposes a partial MP4");
    assert.deepEqual(fs.readdirSync(path.dirname(target)),[]);
    failPart=false;
    assert.equal(await store.materialize(173,video,target),true,"failed transfers can be retried");
    await assert.rejects(store.materialize(174,video,path.join(dir,"wrong.mp4")),/Invalid shared video reference/);
  }finally{await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true})}
});

test("local playback works without shared storage; missing files stay unavailable",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"trailer-local-")),file=path.join(dir,"video.mp4");
  try{
    const store=createTrailerStore();fs.writeFileSync(file,"video");
    assert.equal(await store.materialize(1,{bytes:5},file),true);
    assert.equal(await store.materialize(1,{bytes:6},file),false,"wrong-size local files are not considered complete");
    assert.equal(await store.materialize(1,{bytes:5},path.join(dir,"absent.mp4")),false);
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
