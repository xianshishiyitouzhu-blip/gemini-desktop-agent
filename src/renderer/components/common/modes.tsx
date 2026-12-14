import React from 'react'
import { Compass, MessageCircle, Network, Target, Zap } from 'lucide-react'
import type { GoogleAccountProfile, SlashCommandMode } from '@shared/index'

export function webPendingLabel(accounts: readonly GoogleAccountProfile[]): string | undefined {
  if (accounts.some(a => a.webPending === 'controls')) return '网页加载中…'
  if (accounts.some(a => a.webPending === 'login')) return '登录待核对'
  return undefined
}

export const MODE_META: Record<
  SlashCommandMode,
  { label: string; short: string; icon: React.ReactNode; hint: string }
> = {
  chat: {
    label: '普通聊天',
    short: '聊天',
    icon: <MessageCircle className="w-3.5 h-3.5" />,
    hint: '只发送你输入的文字和添加的附件，不调用本地工具'
  },
  normal: {
    label: '快速',
    short: 'Fast',
    icon: <Zap className="w-3.5 h-3.5" />,
    hint: '直接动手改，适合简单、明确的任务'
  },
  plan: {
    label: '计划',
    short: '/plan',
    icon: <Compass className="w-3.5 h-3.5" />,
    hint: '先写方案给你看，你批准后才改代码'
  },
  swarm: {
    label: 'Swarm 协作',
    short: '/swarm',
    icon: <Network className="w-3.5 h-3.5" />,
    hint: 'Coordinator + 多账号并行 Workers'
  },
  goal: {
    label: '长程目标',
    short: '/goal',
    icon: <Target className="w-3.5 h-3.5" />,
    hint: '自主闭环推进，直至目标达成'
  }
}


export type AccountStatusTone = 'ok' | 'warn' | 'err' | 'idle'

export const ACCOUNT_STATUS_META: Record<
  'ready' | 'unauthenticated' | 'rate_limited' | 'captcha_required' | 'disabled',
  { label: string; tone: AccountStatusTone }
> = {
  ready: { label: '已就绪', tone: 'ok' },
  unauthenticated: { label: '未登录', tone: 'warn' },
  rate_limited: { label: '退避冷却中', tone: 'warn' },
  captcha_required: { label: '触发验证', tone: 'err' },
  disabled: { label: '已停用', tone: 'idle' }
}
