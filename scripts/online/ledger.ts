import {DatabaseSync} from "node:sqlite";

export function freeLedger(path:string,now=Date.now){
  const db=new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS calls(at INTEGER NOT NULL)");
  const day=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles"});
  const read=db.prepare("SELECT at FROM calls ORDER BY at DESC");
  const insert=db.prepare("INSERT INTO calls VALUES (?)");
  const prune=db.prepare("DELETE FROM calls WHERE at < ?");
  function reserve(peek=false){
    db.exec("BEGIN IMMEDIATE");
    try{
      const t=now();
      prune.run(t-26*3600_000);
      const rows=read.all() as {at:number}[];
      if(rows.filter(r=>day.format(r.at)===day.format(t)).length>=450) return -1;
      const delay=(rows[0]?.at??-Infinity)+5001-t;
      if(delay>0) return delay;
      if(!peek) insert.run(t);
      return 0;
    }finally{db.exec("COMMIT")}
  }
  return {reserve,close:()=>db.close()};
}
