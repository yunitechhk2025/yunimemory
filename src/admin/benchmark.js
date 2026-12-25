export function showBenchmark(host,data){
  const root=host.shadowRoot??host.attachShadow({mode:"open"});
  const el=(tag,text,attrs={})=>{
    const node=document.createElement(tag);
    if(text!=null) node.textContent=text;
    for(const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
    return node;
  };
  const block=(cls,...children)=>{
    const div=el("div",null,{class:cls});
    div.append(...children);
    return div;
  };
  const {rows,model,baseline,workflows}=data;
  const controls=rows.filter(r=>r.passed).length;
  const samples=rows.filter(r=>r.plan);
  const passes=rs=>rs.filter(r=>!r.plan.errors.length).length;
  const paired=samples.filter(r=>r.before);
  const retried=samples.filter(r=>r.attempts?.length);
  const missed=samples.filter(r=>r.plan.errors.length);
  const recovered=paired.filter(r=>r.before.errors.length&&!r.plan.errors.length);
  const regressed=paired.filter(r=>!r.before.errors.length&&r.plan.errors.length);
  const median=rs=>{
    const ms=rs.map(r=>r.ms).sort((a,b)=>a-b);
    return ms.length?(ms[Math.floor((ms.length-1)/2)]+ms[Math.floor(ms.length/2)])/2:0;
  };
  const style=el("style",`
    :host{display:block;color:#183239;font:14px/1.5 system-ui,sans-serif}
    *{box-sizing:border-box} .shell{max-width:1140px;margin:auto;padding:22px 12px 60px}
    h1,h2,p{margin:0} h1{font-size:clamp(25px,4vw,34px);letter-spacing:-1px} h2{font-size:18px}
    small,p{font-size:13px;color:#526770} small{display:block} .kicker{font-size:11px;color:#087266;font-weight:750;letter-spacing:1.6px}
    .header,.filters,.row,summary{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
    .cards,.two{display:grid;gap:12px;margin:20px 0;grid-template-columns:repeat(4,minmax(0,1fr))}
    .two{grid-template-columns:1.35fr 1fr}.panel,.card{background:white;border:1px solid #dde5e6;border-radius:14px;padding:18px;min-width:0}
    .card strong{display:block;font-size:26px;font-variant-numeric:tabular-nums;margin:5px 0}
    button,select,input{background:white;color:inherit;font:inherit;border:1px solid #cbd7db;border-radius:8px;padding:8px 11px;max-width:100%}
    button,select,summary{cursor:pointer}button:hover,summary:hover{background:#eff9f7}
    .bar{width:100%;height:6px;background:#edf0f2;border-radius:6px;overflow:hidden}
    .fill{background:#107a6b;height:100%}.row{gap:8px;margin:11px 0 4px;font-variant-numeric:tabular-nums}
    .row b{font-size:13px}.note{padding:12px 14px;border-radius:10px;background:#eef6f5;margin:12px 0}
    .filters{margin:14px 0;justify-content:flex-start;gap:8px}.filters input{flex:1;min-width:150px}
    details{border-top:1px solid #e8edef}summary{padding:13px 0;flex-wrap:nowrap;gap:8px}
    summary span{flex:1;overflow-wrap:anywhere}summary b,summary small{font-size:12px}
    .bad{color:#a23c19}.ok{color:#077367}.facts{padding:0 0 14px 12px;overflow-wrap:anywhere}
    .facts p{margin:5px 0}.pages{display:flex;align-items:center;gap:12px;justify-content:center;margin-top:12px}
    button:disabled{opacity:.45;cursor:default}
    @media(max-width:780px){.cards{grid-template-columns:1fr 1fr}.two{grid-template-columns:1fr}.card,.panel{padding:13px}
    .card strong{font-size:21px}.shell{padding:10px 0 35px}.cards,.two{gap:8px;margin:12px 0}.filters select{flex:1}.filters input{flex-basis:100%}}
  `);
  const box=block("shell");
  const download=el("button","Download JSON");
  download.onclick=()=>{
    const a=el("a",null,{href:URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"})),download:"yuni-intelligence.json"});
    a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);
  };
  const date=str=>new Date(str).toLocaleString("en-GB",{timeZone:"Asia/Hong_Kong",dateStyle:"medium",timeStyle:"short"})+" HKT";
  box.append(block("header",block("",el("div","YUNI  /  EVALUATION"+(data.executionMode?"  /  "+data.executionMode.toUpperCase()+" ACTIVE":""),{class:"kicker"}),el("h1","Intelligence benchmark")),download),
    el("p",rows.length+" fictional cases · "+data.version+" · Offline checks "+date(data.checked)));
  const metric=(name,value,note)=>block("card",el("small",name),el("strong",value),el("small",note));
  const denied=rows.filter(r=>r.category==="Permissions");
  box.append(block("cards",
    metric("Handler checks",controls+" / "+rows.length,"Simulated plans · "+(rows.length-baseline.failedHandlers.length)+" at "+baseline.version),
    metric("Gemini planner",samples.length?passes(samples)+" / "+samples.length:"Unmeasured","After retries · "+retried.length+" interrupted"),
    metric("Access denials",denied.filter(r=>r.paths.disabled==="Access denied").length+" / "+denied.length,"Archive switch off"),
    metric("Planner p50",samples.length?(median(samples.map(r=>r.plan))/1000).toFixed(2)+" s":"—","Final attempt · excludes answers")));
  const categories=[...new Set(rows.map(r=>r.category))];
  const scores=block("panel",el("h2","Planner by category"),el("p",model?model.name+" · "+date(model.started):"No provider run available"));
  for(const category of categories){
    const subset=samples.filter(r=>r.category===category);
    scores.append(block("row",el("span",category),el("b",subset.length?passes(subset)+" / "+subset.length:"—")),
      block("bar",el("div",null,{class:"fill",style:"width:"+(subset.length?100*passes(subset)/subset.length:0)+"%"})));
  }
  const right=block("panel",el("h2","Matched comparison"),
    el("p","Same questions and grants · baseline "+baseline.version),
    block("note",el("b",paired.length?(paired.filter(r=>!r.before.errors.length).length+" → "+passes(paired)+" of "+paired.length+" plans matched"):"No paired sample"),
    el("p",recovered.length+" improved · "+regressed.length+" regressed")),
    el("p",(passes(samples.filter(r=>!r.attempts?.length)))+" / "+samples.length+" on first evaluation · "+retried.length+" retried after interruption"),
    el("h2","Workflow controls"),el("p","Isolated PostgreSQL · synthetic approvals, revocation and replay"));
  for(const w of workflows) right.append(block("row",el("span",w.mode),el("b",w.passed+" / "+w.total+" · "+w.median+" ms")));
  right.append(el("small","Median time for a simulated receipt. LangGraph persists a checkpoint. Hybrid uses it for schedule requests only."),
    block("note",el("b","What the scores cover"),el("p","The planner reads questions. Handler checks inject plans and compare database evidence across admin and boss chat. These scores do not measure final answer quality or real tool completion.")));
  box.append(block("two",scores,right));
  const select=(name,options)=>{
    const n=el("select",null,{"aria-label":name});
    options.forEach(v=>n.append(el("option",v)));
    return n;
  };
  const category=select("Category",["All categories",...categories]);
  const filter=select("Result",["All results","Planner misses","Regressed","Improved","Handler failures","Fixed handlers","Interrupted"]);
  const search=el("input",null,{placeholder:"Find a question or case ID",type:"search","aria-label":"Find a case"});
  const list=block("list"),label=el("small"),back=el("button","Previous"),next=el("button","Next"),page=el("span");
  let offset=0;
  const render=()=>{
    const query=search.value.trim().toLowerCase();
    const shown=rows.filter(r=>(category.selectedIndex===0||category.value===r.category)&&
      [true,missed.includes(r),regressed.includes(r),recovered.includes(r),!r.passed,r.passed&&baseline.failedHandlers.includes(r.id),retried.includes(r)][filter.selectedIndex]&&
      (r.id+" "+r.question+" "+JSON.stringify(r.expected)+" "+(r.plan?.errors.join(" ")??"")).toLowerCase().includes(query));
    label.textContent=shown.length+" cases";
    list.replaceChildren();
    const describe=plan=>plan?(plan.errors.join(", ")||"Matched")+" · "+plan.ms+" ms":"Not measured";
    for(const row of shown.slice(offset,offset+25)){
      const details=el("details"),summary=el("summary");
      const issue=!row.passed||row.plan?.errors.length;
      summary.append(el("small",row.id),el("span",row.question),el("b",issue?"Review":row.plan?"Matched":"Offline",{class:issue?"bad":"ok"}));
      const line=(name,value)=>el("p",name+" · "+value);
      const facts=block("facts",line("Category",row.category));
      if(row.context) facts.append(line("Previous turn",row.context));
      facts.append(line("Expected plan",Object.entries(row.expected).map(([k,v])=>k+"="+v).join(", ")),
        line("Gemini",describe(row.plan)),line(baseline.version,describe(row.before)),
        line("Admin",row.paths.admin),line("Boss",row.paths.boss));
      for(const prior of row.attempts??[]) facts.append(line("Earlier attempt",describe(prior)));
      if(row.paths.disabled) facts.append(line("Archive disabled",row.paths.disabled));
      details.append(summary,facts);list.append(details);
    }
    if(!shown.length) list.append(el("p","No matching cases."));
    back.disabled=offset===0;next.disabled=offset+25>=shown.length;
    page.textContent=shown.length?(offset+1)+"–"+Math.min(offset+25,shown.length):"0";
  };
  for(const node of [category,filter,search]) node.oninput=()=>{offset=0;render()};
  back.onclick=()=>{offset-=25;render()};next.onclick=()=>{offset+=25;render()};
  const inspect=el("button","Review "+missed.length+" misses");
  inspect.onclick=()=>{category.selectedIndex=0;filter.selectedIndex=1;search.value="";offset=0;render();list.scrollIntoView({block:"nearest"})};
  box.append(block("panel",block("header",el("h2","Case explorer"),inspect),block("filters",search,category,filter),label,list,block("pages",back,page,next)));
  root.replaceChildren(style,box);render();
}
