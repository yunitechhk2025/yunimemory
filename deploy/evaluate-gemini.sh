#!/usr/bin/env bash
set -euo pipefail

candidate=${1:?candidate checkout required}
image=$(docker build --quiet "$candidate")
password=$(openssl rand -hex 24)
db=$(docker run --detach --rm --env "POSTGRES_PASSWORD=$password" pgvector/pgvector:pg17 -c listen_addresses=127.0.0.1)
trap 'docker rm -fv "$db" >/dev/null 2>&1 || true' EXIT
for _ in {1..60}; do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres

docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod exec -T app node --input-type=module -e '
  import {pool} from "./src/db.ts";
  try {
    const {rows:[route]}=await pool.query(
      "SELECT model,api_key,(SELECT value FROM app_settings WHERE key=$4) AS compat FROM llm_routes WHERE enabled AND rtrim(base_url,$1)=$2 AND lower(model) LIKE $3 ORDER BY priority,id LIMIT 1",
      ["/","https://generativelanguage.googleapis.com/v1beta/openai","gemini-%","gemini_compat"]);
    if(!route?.api_key) throw Error("No enabled official Gemini route");
    route.transport=process.env.GEMINI_TRANSPORT==="compat" || route.compat===1 ? "compat" : "native";
    process.stdout.write(JSON.stringify(route));
  } finally { await pool.end(); }
' | docker run --rm -i --network "container:$db" \
    --mount "type=bind,src=$candidate/scripts,dst=/app/scripts,readonly" \
    --tmpfs /app/data:rw,noexec,nosuid,uid=1000,gid=1000 \
    --env "YUNI_TEST_DATABASE_URL=postgresql://postgres:$password@127.0.0.1:5432/postgres" \
    "$image" node --input-type=module -e '
      import {readFileSync,existsSync} from "node:fs";
      let route;
      try { route=JSON.parse(readFileSync(0,"utf8")); }
      catch { throw Error("Gemini configuration unavailable"); }
      Object.assign(process.env,{GEMINI_TRANSPORT:route.transport,LLM_MODEL:route.model,LLM_API_KEY:route.api_key,
        LLM_BASE_URL:"https://generativelanguage.googleapis.com/v1beta/openai"});
      try { await import("./scripts/model-fixture.ts"); }
      finally {
        const report="data/qa/customer-qa.model.json";
        if(existsSync(report)) console.log("Fictional Gemini evaluation",readFileSync(report,"utf8"));
      }
    '
