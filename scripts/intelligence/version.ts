import {readFile,readdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const checkout=fileURLToPath(new URL("../../",import.meta.url));
export async function fingerprint(root=checkout,includeTests=false){
  const hash=createHash("sha256");
  const files=["package.json","package-lock.json"];
  for(const dir of includeTests?["src","prompts","db","scripts"]:["src","prompts","db"]){
    for(const entry of await readdir(join(root,dir),{recursive:true,withFileTypes:true})){
      if(!entry.isFile() || entry.name.startsWith(".")) continue;
      const relative=join(dir,entry.parentPath.slice(join(root,dir).length),entry.name);
      if(relative!=="src/admin/intelligence.json" && /\.(?:ts|js|mjs|html|css|sql|json|txt|md)$/u.test(relative)) files.push(relative);
    }
  }
  for(const file of files.sort()){
    const bytes=await readFile(join(root,file));
    hash.update(file+"\0"+bytes.length+"\0").update(bytes);
  }
  return hash.digest("hex");
}

export async function evaluationVersion(root=checkout,transport=process.env.GEMINI_TRANSPORT){
  const digest=await fingerprint(root,true);
  return "Local evaluation "+digest+" "+(transport==="compat"?"compat":"native");
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const current=await fingerprint();
  const target=process.argv[2];
  if(target && current!==await fingerprint(target)) throw Error("Different app code, prompts, schema or dependencies");
  console.log(JSON.stringify({runtime:current,evaluation:await evaluationVersion()}));
}
