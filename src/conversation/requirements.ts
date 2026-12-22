export function requirementsRequest(content: string | null) {
  if (!content || content.length > 180) return;
  const text = content.trim().replace(/[。！!？?.]+$/u, "").trim();
  const zh = /^(?:請|请|麻煩你?|麻烦你?)?\s*(?:幫我|帮我)?\s*(?:總結|总结|整理|歸納|归纳)(?:一下|吓|下)?\s*(?:客戶|客户)?\s*([^。！？\r\n]{1,80}?)\s*(?:嘅|的)\s*(?:要求|需求|需要)(?:呀|吖|啊|啦|喇)?$/u.exec(text);
  const en = /^(?:please )?(?:summari[zs]e|sum up) (?:customer )?(.{1,80}?)(?:['’]s|(?<=s)['’]) (?:requirements|needs|requests)$/iu.exec(text);
  const target = (zh ?? en)?.[1]?.trim();
  if (!target || /^(?:我|你|佢|他|她|大家|我們|我们|我哋|客戶|客户|所有客戶|所有客户|my|our|their|his|her|customer)$/iu.test(target)) return;
  return { target, chinese: Boolean(zh) };
}

export function privateRequest(content: string | null) {
  return /^\s*\/(?:archive|wiki)(?:\s|$)/iu.test(content ?? "") || Boolean(requirementsRequest(content));
}
