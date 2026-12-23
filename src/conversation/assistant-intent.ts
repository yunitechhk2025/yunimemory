import {say,type Language} from "../language.ts";

export function assistantIntent(input?:string|null) {
  if(!input || input.length>500) return;
  const text=input.normalize("NFKC").trim().replace(/^[呃嗯啊哦唔][,， ]+/u,"").replace(/[。!?.]+$/u,"");
  const compact=text.replace(/[\s,]/gu,"");
  if(/^(?:\/rules|(?:please )?(?:list|show|read|tell me)(?: me)? (?:all )?(?:my |the )?(?:saved |standing |current )?(?:rules|preferences|instructions)|what (?:are my (?:current |saved )?(?:rules|preferences)|rules (?:have you saved|do (?:i|you) have)))$/iu.test(text)) return "rules";
  const personal=/[規规][則则]|偏好|[长長]期指示/u.test(compact);
  const reading=/看看|看下|[查睇]看?|有哪些|有[什甚]([么麼])|有咩|[边邊]啲|有[幾几多]|[记記]得|之前保存|講過咩|列出|[记記][得住]了什|[说說]一下|^我[的嘅]/u.test(compact);
  if(personal && reading && !/(?:^[请請]?(?:[记記][住低]|保存)|[删刪]除|修改|改[为為成]|取消|[发發][给給送]|客[户戶]|公司|[隐隱]私|[游遊][戏戲]|合同|[报報][价價]|[写寫]|制定|[解翻][译釋]|[a-z])/iu.test(compact.replace(/whatsapp/giu,""))
     && /^(?:[请請]|麻[烦煩]|看看|查|睇|列出|你|我|[现現]在|目前|而家|有|[给給]|[让讓]|[帮幫]|[说說]|[还還])/u.test(compact)) return "rules";
  if(/(?:未能?|无法|無法)[确確][认認]/u.test(text) && /(?:操作|上一步|[结結]果|[发發]送|日[历曆]|[订訂]单|付款|[任事][务務])/u.test(text)) return "uncertain";
  if(/(?:未能?[确確][认認]|无法确认|不能确认|未能辨[认認]|couldn.t identify|full saved name|完整姓名|哪一位客[户戶])/iu.test(text)
    && /(?:你|[刚剛]才|[头頭]先|[说說]|意思|[为為]什[么麼]|怎[么麼]|回答|回[复覆]|why|you|mean)/iu.test(text)) return "explain";
  if(/(?:whatsapp(?:business)?|客[户戶][库庫]|客[户戶][数數][据據][库庫])(?:的|客[户戶]|[对對][话話]|聊天|[记記][录錄]|消息|[数數][据據]|[吗嗎呢啊]|customer|chats?|history|messages?|records?)*$/iu.test(compact)
    && /^(?:[请請][问問]?)?(?:你|[现現]在|目前|[为為]什[么麼]你?)?(?:[还還]|到底)?(?:能|可|无法|無法|看不到|看不了|[没沒]有[权權]限)|^(?:why)?(?:can|could|do)(?:n?['’]t)?you(?:read|see|access|haveaccess)/iu.test(compact)
    && !/[a-z]/iu.test(compact.replace(/whatsapp/giu,"").replace(/business/giu,"").replace(/^(?:why)?(?:can|could|do)(?:n?['’]t)?you(?:read|see|access|haveaccess)(?:to)?(?:the|my|our|your)?(?:customer)?(?:chats?|history|messages?|records?)?$/iu,""))
    && !/谁|誰|哪|[发發]|[转轉]|昨天|今天|[记記]住|[删刪]除|\d/u.test(compact)) return "access";
  if(/^(?:[请請]|[帮幫]我|[查看]|一下|最近|[现現]在|[还還]|新|[的]|[没沒]|[别別])*有(?:什[么麼]|哪些)(?:新|[的]|[别別])*[信消訊]息[呀啊呢吗嗎]?$/u.test(compact)) return "scope";
  if(/^(?:.{0,18}[, ]+)?(?:你)?(?:[听聽]不[懂明]|[听聽]不明白|[没沒][听聽]懂|理解[錯错]|搞[錯错]|答[錯错]|答非所[问問]|再查一次|重新[查算]|重新[统統][计計]|再[算查]一遍|you misunderstood|try again|check again|that.s not what i asked)(?:白|了|我|[说說][话話]|[吗嗎呀啊呢]|一次|一遍|一下|[请請]| please|[, ]+please)*$/iu.test(text)
    && !/删除|修改|[发發]送|[转轉][发發]|[给給]|[记記]住|\b(?:send|delete|save)\b/iu.test(text)) return "retry";
}
export type AssistantIntent=NonNullable<ReturnType<typeof assistantIntent>>;

export function explainAssistant(intent:AssistantIntent,lang:Language,access:boolean,preview=false) {
  const local=(en:string,cn:string,hk:string)=>say(lang,en,cn,hk);
  if(intent==="uncertain") return local("I couldn’t verify that action. Check its current status before retrying to avoid doing it twice.","上一步的执行结果没有核实。请先确认当前状态，避免重复操作。","上一步的執行結果沒有核實。請先確認目前狀態，避免重複操作。");
  if(intent==="rules") return preview ? local("Personal rules are available in your own authorized WhatsApp chat.","请在已授权的个人 WhatsApp 对话中查看自己的规则。","請在已授權的個人 WhatsApp 對話中查看自己的規則。")
    :local("This account cannot view private rules.","此账号无法查看私人规则。","此帳號無法查看私人規則。");
  if(intent==="scope") return local("Which information would help — recent conversations, unanswered messages or your preferences?","你想看最近的对话、还没回复的消息，还是个人设置？","你想看最近的對話、還未回覆的訊息，還是個人設定？");
  if(intent==="retry") return local("I couldn’t verify which request to retry. Which result needs correcting?","我无法确认要重查哪项结果。你希望我重新核对哪一点？","我無法確認要重查哪項結果。你希望我重新核對哪一點？");
  const reason=intent==="explain" ? local("That prompt means a specific customer could not be identified. It doesn’t apply to a group or personal settings. ","那句提示表示没有匹配到指定客户。查一组客户或个人规则时不需要提供姓名。","那句提示表示沒有匹配到指定客戶。查一組客戶或個人規則時不需要提供姓名。"):"";
  return reason+(access ? local("I can read synced WhatsApp customer chats. I can’t send from the business line.","我可以只读查阅已同步的 WhatsApp 客户对话，不能用客服号发消息。","我可以唯讀查閱已同步的 WhatsApp 客戶對話，不能用客服號發訊息。")
    :local("This account cannot search across customer chats.","此账号当前不能跨客户查询对话。","此帳號目前不能跨客戶查詢對話。"));
}

export function recurringDelivery(text:string) {
  return /每天|每日|每朝|每周|每週|每晚|每天早晨|every (?:day|morning|week)|daily|weekly/iu.test(text)
    && /[发發][给給送]|提醒|[汇彙匯]报|通知|send|remind|report/iu.test(text);
}

export function scheduleNote(lang:Language) {
  return say(lang,"Saving a preference does not schedule delivery. No new automatic message was set up.",
    "这条偏好不会自动创建定时任务，尚未新增定时发送。","這條偏好不會自動建立定時任務，尚未新增定時發送。");
}

export function falseDenial(text:string) {
  return text.split(/[。！？.!?\n]/u).some(line=>/(?:我|这边|這邊|目前|暂时|暫時).{0,45}(?:看不了|看不到|无法|無法|不能|[没沒]有[权權]限|未接入|[没沒]有接入|不能[访訪][问問]).{0,14}(?:whats\s*app|客[户戶][库庫]|客[户戶][对對][话話])|\bI (?:can['’]t|cannot|don['’]t have access to|am unable to) (?:read |see |access |check )?(?:your |the |our )?(?:WhatsApp|customer (?:chats|database))/iu.test(line)
    && !/个人|個人|[实實][时時]|[发發]送|未同步|personal|live |send |unsynced|[「“"]/iu.test(line));
}
