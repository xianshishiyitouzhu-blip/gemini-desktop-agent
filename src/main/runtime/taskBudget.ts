import type { AutoCheckSettings, TaskBudget } from '@shared/index'

/** The first line of a human instruction may lower the global caps. Never
 * consume model text, commands, previous answers or files as budget policy. */
export function newTaskBudget(settings: AutoCheckSettings, userText: string, now = Date.now()): TaskBudget {
  const first = (userText.split('\n# User Request\n').at(-1) ?? '').trimStart().split('\n', 1)[0].trim()
  const limit = /^(?:\/goal\s+)?(?:预算|budget)\s*[:：]\s*(\d{1,3})\s*(?:次|sends?)(?:\s*[,，/]\s*(\d{1,3})\s*(?:分钟|min(?:utes?)?))?\s*[。.]?$/i.exec(first)
  return {
    startedAtMs: now,
    webSends: 0,
    maxWebSends: Math.min(settings.maxWebSends ?? 60, limit ? Math.max(1, Number(limit[1])) : Infinity),
    maxMinutes: Math.min(settings.maxTaskMinutes ?? 120, limit?.[2] ? Math.max(1, Number(limit[2])) : Infinity)
  }
}

export function budgetStop(budget: TaskBudget, now = Date.now()): 'time' | 'sends' | undefined {
  if (now < budget.startedAtMs || now - budget.startedAtMs >= budget.maxMinutes * 60_000) return 'time'
  if (budget.webSends >= budget.maxWebSends) return 'sends'
}

/** Reserve synchronously before entering the transport, shared by all
 * participants. Only an explicit negative acknowledgement frees the slot. */
export function reserveWebSend(budget: TaskBudget, now = Date.now()): boolean {
  if (budgetStop(budget, now)) return false
  budget.webSends++
  return true
}

export function validRestartBudget(b: TaskBudget, settings: AutoCheckSettings, issued: number): boolean {
  return !!b && Number.isSafeInteger(b.startedAtMs) && b.startedAtMs >= 0 && b.startedAtMs <= issued &&
    Number.isSafeInteger(b.maxWebSends) && b.maxWebSends >= 1 && b.maxWebSends <= (settings.maxWebSends ?? 60) &&
    Number.isSafeInteger(b.maxMinutes) && b.maxMinutes >= 1 && b.maxMinutes <= (settings.maxTaskMinutes ?? 120) &&
    Number.isSafeInteger(b.webSends) && b.webSends >= 1 && !budgetStop(b)
}
