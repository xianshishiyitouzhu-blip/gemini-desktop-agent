import type { RunBrowserCheck } from '@shared/index'

/** A request for concrete evidence. This never grants permission, supplies shell
 * text, or interprets a model's claim as proof. Only the user's instruction is used. */
export interface CompletionRequest {
  skip: boolean
  require: 'test' | 'check' | null
  browser?: RunBrowserCheck['required']
}

function userInstruction(input: string): string {
  return input.split('\n# User Request\n').at(-1)?.trim() ?? ''
}

/** Only an explicit continuation, never a different task starting with "continue". */
export function isTaskContinuation(input: string): boolean {
  return /^(?:请?(?:继续(?:吧|完成|做|执行)?|接着做)|go\s+on|keep\s+going|continue|resume)[。！.!]*$/i.test(userInstruction(input))
}

/** Only direct browser work on the requested project, not a reference to
 * browser compatibility, an explanation, or a search of the public web. */
function requestedBrowserWork(text: string): CompletionRequest['browser'] {
  if (/(?:不要|请勿|别|先不|不必|不需要|不用|无需|禁止|跳过|不要再|没有必要)[^。；;\n]{0,12}(?:浏览器|点击|提交|操作)|(?:如何|说明|文档).{0,20}(?:浏览器|browser)|(?:do not|don't|never|without|skip|no)\b.{0,28}\b(?:browser|click|submit|form)\b/i.test(text)) return
  const visit = /(?:用|通过|在|打开|启动|进)(?:内置|受控|本地|真实|的)?浏览器(?:里|中)?.{0,40}(?:打开|查看|检查|核对|验收|实测|实点|实际|点击|填写|提交)|browser_navigate|\b(?:in|using|with|use|open|via)\s+(?:(?:a|the|your|built-in|local|controlled|actual|real)\s+){0,3}browser\b/i
  // A signoff checklist may omit 用 ("；内置浏览器打开 index.html").
  // Require a clause boundary and a local target, not a browser bug description.
  const direct = /(?:^|[。；;，,\n：:])\s*(?:(?:[-*]|\d{1,3}[.、)])\s*)?(?:请|再|然后|最后)?(?:内置|受控)浏览器\s*(?:打开|访问)\s*[\x60"']?/i.exec(text)
  const local = /^(?:本地(?:页面|网页|项目)|(?:\.?[\\/])?(?:[\w.\-\u4e00-\u9fff]+[\\/]){0,12}[\w.\-\u4e00-\u9fff]+\.html?\b|(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?=[:/\s，。；]|$))/i
  const target = direct ? text.slice(direct.index + direct[0].length) : ''
  const explicitLocal = direct && local.test(target) &&
    !/^[^，。；;\n]{0,48}(?:会|时|后)(?:出现|显示错误|报错|白屏|崩溃|卡顿|卡住|闪退)/.test(target)
  if (!explicitLocal && !visit.test(text)) return
  const activity = explicitLocal ? target : text
  const form = /(?:填写|填入|输入|填好|实点|实际操作|提交).{0,10}表单|表单.{0,18}(?:填写|填入|输入|提交)|\b(?:fill|submit|complete)\b.{0,20}\bform\b/i
  if (form.test(activity) || /(?:填写|填入|填好|输入)[^。；;\n]{0,32}(?:提交|点击保存)/.test(activity)) return 'form'
  if (/实点|点一下|点击|点开|实际(?:操作|新增|创建|录入|添加|修改|下单)|操作一次|填写|填入|填好|输入|提交|交互|browser_(?:click|fill|press_key)|\b(?:click|fill|interact|submit|tap|type into)\b/i.test(activity)) return 'interact'
  return 'visit'
}

export function completionRequest(input: string): CompletionRequest {
  const request = userInstruction(input)
  // A constraint on *editing tests* is not an instruction to skip running them.
  const noRun = /(?:请勿|不要|不许|禁止|无需|不必|不用|别|先不|跳过|停止)\s*(?:再|自动|实际)?\s*(?:跑|执行|运行|验收|实测|测试|验证|检查|调用工具|改动?任何(?!测试|用例|单测)|写入)|(?:仅|只)(?:读|分析|解释|讨论|给出?方案|看不改|做计划)/i
  const noAction = /\b(?:read[- ]only|without\s+(?:runn|test|execut|verif|performing (?:any )?(?:tests?|checks?))|(?:do not|don['’]t|never|skip|no)\s+(?:run|test|execut|check|verif|make (?:any )?changes|(?:edit|chang\w*|modify)\b(?!\s+(?:any |the )?(?:tests?|specs?|assertions?|test[- ]?files?)\b))|just (?:explain|review|plan))|^(?:stop|cancel|停下|暂停|取消|不用了)/i
  const skip = noRun.test(request) || noAction.test(request)
  const question = /^(?:如何|怎么|怎样|能否解释|请解释|为什么|what\b|why\b|how\b|explain\b|describe\b|outline\b)/i.test(request)
  const implement = /修复|修好|修正|实现|完成|改好|修改|改完|开发|新增|添加|重构|补全|做完|解决|修一下|改一下|写一个|\b(?:fix|implement|repair|resolve|finish|refactor|add|update|patch|build|create)\b/i.test(request)
  if (skip || !implement || question) return { skip, require: null }
  const tests = /\b(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test|node(?:\.exe)?\s+--test|pytest|unittest|vitest run|go test|cargo test|(?:run|rerun|pass)\b.{0,32}\btests?|and test\b)|(?:运行|执行|跑|重跑|复测|通过|跑通|跑完).{0,12}(?:测试|单测|用例|unittest|pytest)|(?:测试|单测|用例).{0,8}(?:通过|跑通|全绿|跑完)/i.test(request)
  const verify = /实测|验证|验收|自测|检查通过|\b(?:verify|validate|smoke[- ]test|run (?:the )?checks?)\b/i.test(request)
  const browser = requestedBrowserWork(request)
  return { skip: false, require: tests ? 'test' : verify ? 'check' : null, ...(browser ? { browser } : {}) }
}
