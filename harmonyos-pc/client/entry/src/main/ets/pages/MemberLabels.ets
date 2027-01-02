import { MemberState, TurnState } from '../Fleet';
import { RUST, INDIGO, TEAL, SLATE } from './Panel';

export function statusName(state: MemberState | TurnState): string {
  switch (state) {
    case 'absent': return '未找到';
    case 'found': return '已找到';
    case 'verified': return '协议已响应';
    case 'auth': return '需登录或配置';
    case 'blocked': return '权限受限';
    case 'failed': return '调用未通过';
    case 'replied': return '已收到回复';
    case 'busy': return '处理中';
  }
}

export function stateNote(state: MemberState | TurnState): string {
  switch (state) {
    case 'absent': return '启动时未找到这个程序。请选择其他成员。';
    case 'found': return '仅找到程序，尚未验证协议和模型。';
    case 'verified': return '协议已响应，尚未验证模型回复。';
    case 'auth': return '请检查专用离线环境的登录或配置。';
    case 'blocked': return '权限受限，本次操作已停止。';
    case 'failed': return '本次调用未通过，请检查离线启动器。';
    case 'replied': return '已收到本轮回复，模型可能由本机模拟。';
    case 'busy': return '正在等待结果，保持前台即可自动刷新。';
  }
}

export function stateColor(state: MemberState | TurnState): string {
  if (state === 'auth' || state === 'blocked' || state === 'failed') {
    return RUST;
  }
  if (state === 'verified' || state === 'busy') {
    return INDIGO;
  }
  return state === 'replied' ? TEAL : SLATE;
}
