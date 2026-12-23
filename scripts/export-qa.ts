import {mkdir,writeFile,readFile} from "node:fs/promises";
export type QA={question:string;filter:string;date:string;count:boolean;expected:number;answer:string};

export async function exportQA(rows:QA[]) {
  const out="data/qa";
  await mkdir(out,{recursive:true});
  const csv=[["ID","Question","Filter","Period","Format","Expected contacts","Verified reply","Admin","Boss"],
    ...rows.map((row,i)=>[i+1,row.question,row.filter,row.date,row.count?"Count":"List",row.expected,row.answer,"Pass","Pass"])]
    .map(line=>line.map(x=>'"'+String(x).replaceAll('"','""')+'"').join(",")).join("\r\n");
  const template=await readFile(new URL("./qa-viewer.html",import.meta.url),"utf8");
  const json=JSON.stringify(rows);
  await Promise.all([
    writeFile(out+"/customer-qa.csv","\uFEFF"+csv+"\r\n"),
    writeFile(out+"/customer-qa.json",json),
    writeFile(out+"/customer-qa.html",template.replace("/*DATA*/",()=>json.replaceAll("<","\\u003c")))
  ]);
}
