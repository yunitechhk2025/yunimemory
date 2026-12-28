import { redactSensitive } from "../sensitive.ts";

const common = new Set("the this that about what which where when who how why and for with could would please does did can you tell our have was are will has from your 請問 请问 可以 幫我 帮我 什麼 什么 點樣 幾時 係咪 我想 知道".split(" "));
const termLimit=64;
const segmenter=new Intl.Segmenter(undefined,{granularity:"word"});
const compactScript=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function terms(text:string) {
  const normalized=redactSensitive(text).normalize("NFKC").toLowerCase();
  const tokens=normalized.match(/[\p{L}\p{M}\p{N}]+/gu)??[];
  const found=new Set<string>();
  for (const token of tokens) {
    if (compactScript.test(token)) {
      for (const {segment,isWordLike} of segmenter.segment(token)) {
        if (isWordLike && segment.length>=2 && !common.has(segment)) found.add(segment);
      }
      const points=Array.from(token);
      for (let i=1;i<points.length;i++) {
        const pair=points[i-1]+points[i];
        if (!common.has(pair)) found.add(pair);
      }
    } else if (token.length>=2 && token.length<=64 && !common.has(token)) {
      found.add(token);
    }
  }
  const ordered=[...found];
  if (ordered.length<=termLimit) return ordered;
  return Array.from({length:termLimit},(_,i)=>ordered[Math.round(i*(ordered.length-1)/(termLimit-1))]);
}

export function historyTerms(question:string):{current:string[];prior:string[]} {
  let current=question;
  let prior="";
  try {
    const decoded:unknown=JSON.parse(question);
    if (decoded && typeof decoded==="object" && "currentRequest" in decoded && "priorRequest" in decoded &&
        typeof decoded.currentRequest==="string" && typeof decoded.priorRequest==="string") {
      current=decoded.currentRequest;
      prior=decoded.priorRequest;
      if("earlierRequest" in decoded && typeof decoded.earlierRequest==="string")
        prior=decoded.earlierRequest+"\n"+prior;
    }
  } catch {}
  const currentTerms=terms(current);
  const used=new Set(currentTerms);
  return {current:currentTerms,prior:terms(prior).filter(term=>!used.has(term))};
}

function historySearchTermsSql(currentParam:string,priorParam:string) {
  return `SELECT term, weight *
      CASE WHEN term ~ '^[0-9]+$' THEN 0.5 WHEN char_length(term)>2 THEN 1.25 ELSE 1 END AS weight
    FROM (
      SELECT unnest(${currentParam}::text[]) AS term,1.0 AS weight
      UNION ALL
      SELECT unnest(${priorParam}::text[]) AS term,0.45 AS weight
    ) terms`;
}

export function historyRankedSql(currentParam:string,priorParam:string) {
  return `search_terms AS MATERIALIZED (
    SELECT term,weight/sqrt(greatest(1,(SELECT count(*) FROM eligible
      WHERE strpos(search_body,term)>0))) AS weight
    FROM (${historySearchTermsSql(currentParam,priorParam)}) terms
  ), ordered AS (
    SELECT *,row_number() OVER (ORDER BY sent_at DESC,message_id DESC)::int AS position,
      row_number() OVER (PARTITION BY direction ORDER BY sent_at DESC,message_id DESC) AS speaker_position,
      count(*) OVER ()::int AS total,
      (SELECT coalesce(sum(weight),0) FROM search_terms WHERE strpos(search_body,term)>0) AS hits
    FROM eligible
  ),
  neighbors AS (
    SELECT *, lag(sent_at) OVER timeline AS newer_at, lead(sent_at) OVER timeline AS older_at,
      lag(hits,1,0) OVER timeline AS newer_hits, lead(hits,1,0) OVER timeline AS older_hits
    FROM ordered WINDOW timeline AS (ORDER BY position)
  ), scored AS (
    SELECT *, greatest(
      CASE WHEN newer_at-sent_at<=interval '4 hours' THEN 0.8+0.55*newer_hits ELSE 0 END,
      CASE WHEN sent_at-older_at<=interval '4 hours' THEN 0.8+0.55*older_hits ELSE 0 END
    ) AS paired_score
    FROM neighbors
  ), ranked AS (
    SELECT *, row_number() OVER (ORDER BY hits+paired_score DESC,position) AS relevance,
      row_number() OVER (PARTITION BY floor(5*(position-1)::double precision/total)
        ORDER BY hits+paired_score DESC,position) AS timeline_rank
    FROM scored
  )`;
}

export function historyOrderSql(limitSql:string) {
  return `CASE
    WHEN position=1 THEN 0
    WHEN speaker_position=1 THEN 1
    WHEN hits+paired_score>0 AND relevance<=greatest(1,${limitSql}::int/2) THEN 2
    WHEN position=total THEN 3
    WHEN position=total-1 THEN 4
    WHEN hits+paired_score>0 AND relevance<=${limitSql}::int THEN 5
    WHEN timeline_rank=1 THEN 6
    ELSE 7 END,
    CASE WHEN hits+paired_score>0 THEN relevance END,position`;
}
