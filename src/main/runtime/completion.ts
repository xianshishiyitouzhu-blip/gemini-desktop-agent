import type { RunBrowserCheck } from '@shared/index'
import { isDirectCheck } from '@shared/contracts/reports'

/** A request for concrete evidence. This never grants permission, supplies shell
 * text, or interprets a model's claim as proof. Only the user's instruction is used. */
export interface CompletionRequest {
  skip: boolean
  require: 'test' | 'check' | null
  browser?: RunBrowserCheck['required']
  /** A narrow user opt-out, not a source of new capabilities. */
  projectTools?: true
  /** Do not request another test after the user limited the run to one pass. */
  singleCheck?: true
  /** Local-only comparison criteria; never turned into tool calls or put in reminders. */
  artifacts?: RequestedArtifact[]
  commands?: string[]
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
  if (skip || isExplanation(request)) return { skip, require: null }
  const implement = /修复|修好|修正|实现|完成|改好|修改|改完|开发|新增|添加|重构|补全|做完|解决|修一下|改一下|(?:做|写|搞|创建|生成|新建)(?:一[个份套]|个)|\b(?:fix|implement|repair|resolve|finish|refactor|add|update|patch|build|create)\b/i.test(request)
  const action = /运行|执行|重?跑|复测|通过|验收|自测|实测|\b(?:run|rerun|execute|pass|verify|validate)\b/i.test(request)
  const tests = (implement || action || /^(?:请\s*)?(?:node\s+--test|npm (?:run )?test|pytest)\s*[.。!！]?$/i.test(request)) &&
    /(?:\b(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test|node(?:\.exe)?\s+--test|pytest|unittest|vitest run|go test|cargo test|dotnet test|(?:run|rerun|pass)\b.{0,32}\btests?|and test\b))|(?:运行|执行|跑|重跑|复测|通过|跑通|跑完).{0,12}(?:测试|单测|用例|unittest|pytest)|(?:测试|单测|用例).{0,8}(?:通过|跑通|全绿|跑完)/i.test(request)
  const browser = requestedBrowserWork(request)
  const verify = (implement || action) && /实测|验证|验收|自测|检查通过|\b(?:verify|validate|smoke[- ]test|run (?:the )?checks?)\b/i.test(request)
  // An explicit UI check has its own evidence; it is not a request to run an unrelated build.
  return { skip: false, require: tests ? 'test' : verify && !browser ? 'check' : null, ...(browser ? { browser } : {}) }
}

function isExplanation(text: string): boolean {
  return /^(?:(?:请|帮忙|帮我|麻烦)\s*)*(?:如何|怎么|怎样|能否解释|解释|说明|为什么|what\b|why\b|how\b|explain\b|describe\b|outline\b|tell me\b)|(?:教程|文档|说明|解释).{0,12}(?:如何|怎样|怎么)|\b(?:explain|describe|document)\s+how\s+to\b/i.test(text)
}

export interface RequestedArtifact {
  file: string
  literal?: string
}

/** Require a write receipt only for a clearly named output. Do not treat file
 * references, examples, inputs, URLs, or instructions about editing as writes. */
function namedOutputs(text: string): RequestedArtifact[] {
  const outputs: RequestedArtifact[] = []
  const directive = /(?:保存(?:为|到)|另存为|写入到?|写到|输出(?:为|到)|命名为|创建|生成|新建|(?:做|编写|写|创建|生成|新建)(?:一[个份])?(?:结果|输出)?文件|\b(?:save\s+(?:as|to)|write(?:\s+to)?|create)(?:\s+(?:a\s+|the\s+)?file(?:\s+named)?)?\s+)\s*[:：]?\s*[\x60"'“「]?((?:\.?[\\/])?(?:[\w.\-\u4e00-\u9fff]{1,100}[\\/]){0,10}[\w.\-\u4e00-\u9fff]{1,100}\.[a-z0-9]{1,12})(?=$|[\x60"'”」\s,，。；;！!、:：]|[，。]?并)/gi
  for (const match of text.matchAll(directive)) {
    const before = text.slice(Math.max(0, match.index - 18), match.index)
    if (/(?:不要|不用|禁止|请勿|别|先不|不允许|无需|无需再|do not|don't|never|without)\s*(?:再|去)?\s*$/i.test(before)) continue
    const file = match[1]!.replace(/\\/g, '/')
    if (file.startsWith('/') || file.split('/').includes('..')) continue
    const rest = text.slice(match.index! + match[0].length, match.index! + match[0].length + 230)
    const value = /^[\x60"'”」]?\s*[,，:：]?\s*(?:内容(?:必须)?(?:为|是)|内容[:：]|(?:with )?(?:contents?|containing)(?:\s+of)?)\s*(?:[“"\x60]([^”"\x60\r\n]{1,160})[”"\x60]|(-?\d+(?:\.\d+)?)(?=$|[。；;，,\s]))/i.exec(rest)
    outputs.push({ file, ...(value ? { literal: value[1] ?? value[2] } : {}) })
    if (outputs.length >= 24) break
  }
  return outputs
}

/** A standalone negative list, not a mention, quote or tool output. Never
 * infer permission to do anything from the absence of such a list. */
function excludesDesktopExtensions(text: string): boolean {
  return text.split(/[，,。；;！!？?\n]/).some(clause => {
    const match = /^(?:请)?(?:不调用|不使用|不用|不要(?:调用|使用)|禁止(?:调用|使用)?)([^“”‘’"'`]{1,80})$/.exec(clause.trim())
    if (!match) return false
    const words = new Set(match[1]!.toLowerCase().split(/、|以及|或者|或|和|与|及/).map(s => s.trim()))
    return words.has('mcp') && words.has('子代理') && (words.has('电脑控制') || words.has('电脑操作'))
  })
}

/** A small allow-list of explicit runner names. Match the requested command,
 * not an unrelated passing script. This is a comparison, never shell input. */
export function taskRequirements(input: string): CompletionRequest {
  const text = userInstruction(input)
  const request = completionRequest(input)
  if (!text || isExplanation(text) || /只读|只分析|只解释|只做计划|禁止写|不要写|不改动|read[- ]only|just (?:explain|plan|review)|do not (?:make changes|write)/i.test(text)) return request
  if (excludesDesktopExtensions(text)) request.projectTools = true
  const artifacts = namedOutputs(text)
  if (artifacts.length) request.artifacts = artifacts
  if (request.skip) return request
  const commands = new Set<string>()
  let once = false
  const runs = /(?:^|(?:运行|执行|重?跑)(?:\s*(?:一|1)\s*(?:次|遍|轮))?|跑通|通过|验收[:：]?|\b(?:run|execute|rerun|pass)\s+|[；;、])\s*[\x60"']?((?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|build|typecheck|lint|check)(?::[\w-]+)?|node(?:\.exe)?\s+--test(?:\s+[\w./\\-]+\.[cm]?js)?|(?:python(?:\.exe)?\s+-m\s+)?(?:pytest|unittest)(?:\s+discover)?|go test(?:\s+\.\/\.\.\.)?|cargo test|dotnet test|vitest run)(?=$|[\s，,。；;、.!\x60"'！]|到通过|通过)/gi
  for (const match of text.matchAll(runs)) {
    const command = match[1]!.replace(/\s+/g, ' ')
    if (!isDirectCheck(command)) continue
    commands.add(command)
    // Bind "once" to the runner, not to a ticket name or a UI action.
    const after = text.slice(match.index + match[0].length)
    if (/(?:运行|执行|跑)\s*(?:一|1)\s*(?:次|遍|轮)/.test(match[0]) ||
        /^[\x60"']?\s*(?:[，,。;；]\s*)?(?:(?:(?:只|仅|最多|限)(?:需要|允许|能)?(?:运行|执行|跑|测试|检查)?\s*)?(?:一|1)\s*(?:遍|次|轮)|(?:(?:just|only)\s+)?once\b)/i.test(after)) once = true
  }
  if (commands.size) {
    request.commands = [...commands]
    if (once || /(?:不要|不用|禁止|别|无需|不许|不准)(?:自动)?(?:复测|复检|重跑|重复(?:运行|执行|测试))|\b(?:no|never|do not|don['’]t)\s+(?:repeat|rerun|retest)\b/i.test(text)) {
      request.singleCheck = true
    }
    request.require ??= 'check'
  }
  return request
}
