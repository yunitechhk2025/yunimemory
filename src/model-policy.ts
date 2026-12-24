export function allowedModel(model:string,baseUrl:string):boolean {
  const url=URL.parse(baseUrl);
  if(!url || !model.trim()) return false;
  let route:string;
  try {route=decodeURIComponent(model+" "+url.href).normalize("NFKC").toLowerCase()}
  catch {return false}
  return !route.includes("qwen") && !route.includes("dashscope") && !route.includes("通义千问") && !route.includes("通義千問");
}
