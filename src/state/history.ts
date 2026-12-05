// 编辑历史（撤销/重做）：重新解析时必须再次核对复用资格；
// 规则修改先使全部图表待建（本文件只负责文本；调用方在 setDraft 时升规则版本）。
import type { TextEdit, TextIdentityState } from '../core/tokens';

export interface HistorySnapshot {
  state: TextIdentityState;
  label: string;
}

export interface EditHistoryStack {
  /** past 栈：past[past.length-1] 是当前状态的前一步 */
  past: HistorySnapshot[];
  present: HistorySnapshot;
  future: HistorySnapshot[];
}

export function createHistoryStack(state: TextIdentityState, label = '初始稿'): EditHistoryStack {
  return { past: [], present: { state, label }, future: [] };
}

export function pushHistory(
  stack: EditHistoryStack,
  state: TextIdentityState,
  label: string,
  /** 改动本身；供撤销时按标量范围校验 */
  _edit?: TextEdit,
): EditHistoryStack {
  void _edit;
  return {
    past: [...stack.past, stack.present],
    present: { state, label },
    future: [], // 新编辑会丢弃重做分支
  };
}

export function undo(stack: EditHistoryStack): EditHistoryStack | null {
  if (stack.past.length === 0) return null;
  const prev = stack.past[stack.past.length - 1]!;
  return {
    past: stack.past.slice(0, -1),
    present: prev,
    future: [stack.present, ...stack.future],
  };
}

export function redo(stack: EditHistoryStack): EditHistoryStack | null {
  if (stack.future.length === 0) return null;
  const next = stack.future[0]!;
  return {
    past: [...stack.past, stack.present],
    present: next,
    future: stack.future.slice(1),
  };
}
