// Private shared storage for rendered trailers. Database sync carries the small
// manifest reference; MP4 bytes travel separately and are cached on each machine.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { supabaseAdminHeaders } from "./studio-secrets.mjs";

const BUCKET="mpg-trailers";
const CHUNK_BYTES=8*1024*1024;
const MAX_BYTES=1024*1024*1024;
export const TRAILER_SYNC_QUERY="SELECT id,benchmark_version,rubric_json FROM results WHERE test_id IN ('pengi-trailer','universe-video','collab-chat') AND status='complete'";

export function createTrailerStore({config,fetchImpl=fetch}={}){
  const base=config?.base.replace(/\/rest\/v1$/,"/storage/v1");
  const headers=config ? supabaseAdminHeaders(config.key) : {};
  const downloads=new Map();
  let bucketReady=false;
  async function request(route,options={}){
    for(let attempt=0;;attempt++){
      try{
        const response=await fetchImpl(`${base}/${route}`,{...options,redirect:"error",headers:{...headers,...options.headers},signal:AbortSignal.timeout(60_000)});
        if(response.status>=500&&attempt<2){await response.body?.cancel();continue}
        return response;
      }catch(error){if(attempt>=2)throw new Error("Shared video storage could not be reached",{cause:error})}
    }
  }
  async function ensureBucket(){
    if(bucketReady)return;
    let response=await request("bucket");
    if(!response.ok)throw new Error(`Shared video storage is unavailable (HTTP ${response.status})`);
    if(!(await response.json()).some(bucket=>bucket.id===BUCKET)){
      response=await request("bucket",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:BUCKET,name:BUCKET,public:false,file_size_limit:CHUNK_BYTES,allowed_mime_types:["application/octet-stream","application/json"]})});
      if(!response.ok){
        await response.body?.cancel();response=await request("bucket");
        if(!response.ok||!(await response.json()).some(bucket=>bucket.id===BUCKET))throw new Error("Could not create private video storage");
      }else await response.body?.cancel();
    }
    bucketReady=true;
  }
  async function put(key,body,type){
    const response=await request(`object/${BUCKET}/${key}`,{method:"POST",headers:{"Content-Type":type,"x-upsert":"true"},body});
    if(!response.ok)throw new Error(`Video upload failed (HTTP ${response.status})`);
    await response.body?.cancel();
  }
  async function publish(resultId,file){
    if(!config)return null;
    const size=fs.statSync(file).size;
    if(!Number.isSafeInteger(Number(resultId))||Number(resultId)<=0||size<=0||size>MAX_BYTES)throw new Error("Invalid trailer file");
    const hash=createHash("sha256");
    for await(const chunk of fs.createReadStream(file))hash.update(chunk);
    const sha256=hash.digest("hex"),prefix=`r${resultId}/${sha256}`,key=`${prefix}/manifest.json`;
    await ensureBucket();
    const existing=await request(`object/${BUCKET}/${key}`);
    if(existing.ok){await existing.body?.cancel();return {key,sha256,bytes:size}}
    if(![400,404].includes(existing.status))throw new Error(`Video storage lookup failed (HTTP ${existing.status})`);
    await existing.body?.cancel();
    const input=await fs.promises.open(file,"r");
    const parts=[];
    try{
      for(let offset=0;offset<size;){
        const buffer=Buffer.alloc(Math.min(CHUNK_BYTES,size-offset));
        let read=0;
        while(read<buffer.length){
          const {bytesRead}=await input.read(buffer,read,buffer.length-read,offset+read);
          if(!bytesRead)throw new Error("Trailer changed during upload");
          read+=bytesRead;
        }
        await put(`${prefix}/part-${parts.length}`,buffer,"application/octet-stream");
        parts.push(read);offset+=read;
      }
    }finally{await input.close()}
    // Publish last: a peer can never discover a partially uploaded video.
    await put(key,JSON.stringify({bytes:size,sha256,parts}),"application/json");
    return {key,sha256,bytes:size};
  }
  async function download(resultId,video,file){
    const storage=video?.storage;
    if(!config||!storage)return false;
    const prefix=`r${Number(resultId)}/${storage.sha256}`;
    if(!/^[a-f0-9]{64}$/.test(storage.sha256||"")||storage.key!==`${prefix}/manifest.json`)throw new Error("Invalid shared video reference");
    const response=await request(`object/${BUCKET}/${storage.key}`);
    if(!response.ok)throw new Error(`Shared video is not available (HTTP ${response.status})`);
    const manifest=await response.json();
    if(!Number.isSafeInteger(manifest.bytes)||manifest.bytes<=0||manifest.bytes>MAX_BYTES||manifest.bytes!==video.bytes||manifest.sha256!==storage.sha256||!Array.isArray(manifest.parts)||manifest.parts.length!==Math.ceil(manifest.bytes/CHUNK_BYTES)||manifest.parts.some((size,index)=>size!==Math.min(CHUNK_BYTES,manifest.bytes-index*CHUNK_BYTES)))throw new Error("Invalid shared video manifest");
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const temporary=`${file}.${randomUUID()}.partial`;
    const output=await fs.promises.open(temporary,"wx");
    const hash=createHash("sha256");
    try{
      for(let index=0;index<manifest.parts.length;index++){
        const part=await request(`object/${BUCKET}/${prefix}/part-${index}`);
        if(!part.ok)throw new Error(`Video transfer failed (HTTP ${part.status})`);
        const data=Buffer.from(await part.arrayBuffer());
        if(data.length!==manifest.parts[index])throw new Error("Incomplete video transfer");
        hash.update(data);await output.writeFile(data);
      }
      if(hash.digest("hex")!==manifest.sha256)throw new Error("Video transfer checksum mismatch");
      await output.close();
      await fs.promises.rename(temporary,file);
      return true;
    }finally{await output.close().catch(()=>{});await fs.promises.rm(temporary,{force:true})}
  }
  async function materialize(resultId,video,file){
    if(fs.existsSync(file)&&fs.statSync(file).size>0&&(!video?.bytes||fs.statSync(file).size===video.bytes))return true;
    if(!downloads.has(file))downloads.set(file,download(resultId,video,file).finally(()=>downloads.delete(file)));
    return downloads.get(file);
  }
  return {enabled:Boolean(config),publish,materialize};
}
