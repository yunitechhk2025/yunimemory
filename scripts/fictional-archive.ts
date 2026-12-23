export const periods:Record<string,[string,string]>={
  today:["2024-03-06","2024-03-06"],yesterday:["2024-03-05","2024-03-05"],
  "this week":["2024-03-04","2024-03-06"],"last week":["2024-02-26","2024-03-03"],
  "this month":["2024-03-01","2024-03-06"],"last month":["2024-02-01","2024-02-29"],
  all:["2024-01-01","2024-03-06"]
};
export const fixture:[string,string,boolean][]=[
  ["Avery","2024-02-29 23:59",false],["Avery","2024-03-06 00:00",false],
  ["Avery","2024-03-06 09:15",true],["Robin","2024-03-03 23:59",true],
  ["Drew","2024-03-04 00:00",false],["Drew","2024-03-05 23:59",true],
  ["Jules","2024-03-05 14:00",false],["Jules","2024-03-06 10:23",false],
  ["Lou","2024-03-06 11:00",true],["Lou","2024-03-06 11:02",true],
  ["Alex","2024-03-06 15:00",false],["Jo","2024-03-06 16:30",false],
  ["Sage","2024-03-01 00:00",false],["Chris","2024-02-27 10:00",false]
];
export const people=Array.from(new Set(fixture.map(([name])=>name)));
export function expected(date:string,filter:string) {
  const [start,end]=periods[date];
  const matches=[];
  for(const name of people){
    const all=fixture.filter(r=>r[0]===name);
    const range=all.filter(r=>r[1]>=start && r[1].slice(0,10)<=end);
    if(!range.length) continue;
    const row=filter==="new" ? (range[0]===all[0]?range[0]:undefined)
      :filter==="waiting" ? (!all.at(-1)![2] && range.at(-1)===all.at(-1)?range.at(-1):undefined)
      :filter==="all"?range.at(-1):range.filter(r=>r[2]===(filter==="outbound")).at(-1);
    if(row) matches.push(row);
  }
  return matches.sort((a,b)=>b[1].localeCompare(a[1]));
}
