import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { compileGrammar } from '../core/compiler';
import {
  applyTextEdit,
  initialIdentityState,
  retargetIdentityState,
  tokenizeScalars,
  type InputToken,
  type TextEdit,
  type TextIdentityState,
} from '../core/tokens';
import { ForestParser, type CancelToken } from '../core/parser';
import { createStepRunner, liveReuseStats, type StepHandle } from '../core/pipeline';
import { computeFiniteInfo, unrankTree, type FiniteInfo, type TreeExtraction } from '../core/tree';
import type {
  CompiledGrammar,
  DerivationResult,
  ForestNode,
  IncrementalStats,
  StepEvent,
} from '../core/types';
import { experimentsDB, type ExperimentRecord } from '../db/idb';
import {
  createHistoryStack,
  pushHistory,
  redo as redoStack,
  undo as undoStack,
  type EditHistoryStack,
} from './history';
import {
  grammarFingerprint,
  snapshotGrammar,
  type GrammarSnapshot,
  type StoredRun,
} from '../core/serialize';

export interface RunState {
  runId: number;
  runDraftVersion: number;
  /** 运行绑定的文本修订（与 draftVersion / selectionRevision 独立） */
  runTextRevision: number;
  inputSnapshot: string; // 本次运行绑定的输入文本，永不回填
  draftFingerprint: string;
  status: DerivationResult['status'] | 'idle';
  events: StepEvent[];
  liveSnapshot: ReturnType<ForestParser['snapshot']> | null;
  result: DerivationResult | null;
  finiteInfo: FiniteInfo | null;
  grammarSnapshot: GrammarSnapshot | null;
  /** 运行模式（增量/全量） */
  mode: 'incremental' | 'full';
  reuse: IncrementalStats | null;
  /** 未完成时：是否已有更早版本的可读结果（明确来源版本，不与当前混边） */
  pending: boolean;
  priorRunId: number | null;
}

const IDLE_RUN: RunState = {
  runId: 0,
  runDraftVersion: -1,
  runTextRevision: -1,
  inputSnapshot: '',
  draftFingerprint: '',
  status: 'idle',
  events: [],
  liveSnapshot: null,
  result: null,
  finiteInfo: null,
  grammarSnapshot: null,
  mode: 'full',
  reuse: null,
  pending: false,
  priorRunId: null,
};

export interface Highlight {
  productionId: string | null;
  nodeId: number | null;
  ranges: [number, number][]; // 标量半开区间
  /** 选中的是复用节点时，附带依赖/边界身份信息 */
  inspectKey: string | null;
}

/** 选区状态：独立修订；选中语法符号时映射真实存活节点，已删除则转失效 */
export interface Selection {
  productionId: string | null;
  nodeId: number | null;
  /** 选中时该节点的稳定身份键（用于在新版本中映射真实存活节点） */
  nodeKey: string | null;
  /** 选中时绑定的文本修订 */
  textRevision: number;
  invalidated: boolean;
  /** 失效原因（例如“所选节点所属字符已删除”） */
  invalidReason: string | null;
  inspectKey: string | null;
}

export const EMPTY_SELECTION: Selection = {
  productionId: null,
  nodeId: null,
  nodeKey: null,
  textRevision: -1,
  invalidated: false,
  invalidReason: null,
  inspectKey: null,
};

export interface EditHistoryEntry {
  revision: number;
  from?: number;
  to?: number;
  insert?: string;
  /** reset = 整串重置（撤销/导入） */
  kind: 'edit' | 'reset' | 'update';
  summary: string;
  at: string;
}

export const DEFAULT_DRAFT = `NT: S
START: S
#cat S -> S S
#term S -> "a"`;

export const LIST_DRAFT = `NT: L, I
START: L
#nil L ->
#single L -> I
#cons L -> L "," I
#item I -> "a"
#paren I -> "(" L ")"`;

const LIST_200 = '(' + Array.from({ length: 200 }, () => 'a').join(',') + ')';

export const SAMPLES: Record<string, { draft: string; input: string }> = {
  'Catalan 歧义 S→SS|a': {
    draft: DEFAULT_DRAFT,
    input: 'aaaa',
  },
  '空串与空推导环 S→S|ε': {
    draft: `NT: S
START: S
#loop S -> S
#eps S ->`,
    input: '',
  },
  '左递归表达式 S→Sa|a': {
    draft: `NT: S
START: S
#rec S -> S "a"
#base S -> "a"`,
    input: 'aaa',
  },
  '表情拼接（码点边界）': {
    draft: `NT: S
START: S
#cat S -> S S
#g S -> "😀"
#t S -> "👍"`,
    input: '😀👍😀',
  },
  '递归括号列表（200 元素）': {
    draft: LIST_DRAFT,
    input: LIST_200,
  },
};

function uid(): string {
  return 'exp-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
}

/** 把选中节点映射到新版本中的真实存活节点；找不到则转失效（绝不指向旁边同字字符） */
type NodePool = Pick<DerivationResult, 'nodes'> | { nodes: ReturnType<ForestParser['snapshot']>['nodes'] } | null;

function remapSelection(
  previous: Selection,
  previousResult: NodePool,
  nextResult: NodePool,
  removedIdentities: number[],
): Selection {
  if (!previous.productionId && previous.nodeId === null) return previous;
  const removed = new Set(removedIdentities);
  const prevNode = (
    previous.nodeId !== null && previousResult ? previousResult.nodes[previous.nodeId] : null
  ) as ForestNode | null | undefined;
  if (prevNode) {
    if (prevNode.kind === 'terminal' && removed.has(prevNode.identity)) {
      return {
        ...previous,
        nodeId: null,
        nodeKey: null,
        invalidated: true,
        invalidReason: `所选终结符（字符 #${prevNode.identity}）已随编辑删除，不再指向相邻同字节点`,
      };
    }
    if (prevNode.kind === 'symbol' && prevNode.provenance?.boundary) {
      const { left, right } = prevNode.provenance.boundary;
      if (removed.has(left) || removed.has(right)) {
        return {
          ...previous,
          nodeId: null,
          nodeKey: null,
          invalidated: true,
          invalidReason: `所选符号节点 [${prevNode.start},${prevNode.end}) 的边界字符已删除或替换`,
        };
      }
    }
  }
  if (!nextResult) return previous;
  // 按稳定身份键在新结果中寻找真实存活节点
  const key = previous.nodeKey ?? (prevNode ? prevNode.key : null);
  if (!key) {
    return { ...previous, invalidated: true, invalidReason: '所选节点已不存在于新森林' };
  }
  const found = nextResult.nodes.find((n) => n.key === key);
  if (!found) {
    return {
      ...previous,
      nodeId: null,
      invalidated: true,
      invalidReason: '所选节点在新版本中已失效（边界/依赖已变），不映射到旁边同字节点',
    };
  }
  return {
    ...previous,
    nodeId: found.id,
    nodeKey: found.key,
    textRevision: -1,
    invalidated: false,
    invalidReason: null,
  };
}

export function useWorkbench() {
  const [experimentId] = useState(() => uid());
  const [experimentName, setExperimentName] = useState('未命名实验');
  const [draft, setDraftState] = useState(DEFAULT_DRAFT);
  const [draftVersion, setDraftVersion] = useState(1);
  const [budgetLimit, setBudgetLimit] = useState(0);
  const [run, setRun] = useState<RunState>(IDLE_RUN);
  const [selection, setSelection] = useState<Selection>(EMPTY_SELECTION);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [history, setHistory] = useState<ExperimentRecord[]>([]);
  const [savedRunIds, setSavedRunIds] = useState<string[]>([]);
  const [saveMessage, setSaveMessage] = useState('');
  const [stepping, setStepping] = useState(false);
  const [storedRuns, setStoredRuns] = useState<StoredRun[]>([]);
  const [continuous, setContinuous] = useState(false);
  const [composing, setComposing] = useState(false);
  const [editLog, setEditLog] = useState<EditHistoryEntry[]>([]);
  const [rankText, setRankText] = useState('0');
  const [textState, setTextState] = useState<TextIdentityState>(() =>
    initialIdentityState('aaaa'),
  );
  const [historyStack, setHistoryStack] = useState<EditHistoryStack>(() =>
    createHistoryStack(initialIdentityState('aaaa')),
  );

  const runnerRef = useRef<{
    handle: StepHandle;
    getResult: () => DerivationResult | null;
    getFiniteInfo: () => FiniteInfo | null;
  } | null>(null);
  const runSeq = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const prevRunRef = useRef<RunState | null>(null);
  /** 成功运行后保留的上一版结果：用于增量复用与差异呈现 */
  const lastSuccessfulRef = useRef<DerivationResult | null>(null);
  const lastSuccessfulFingerprintRef = useRef<string>('');
  /** 上次做过选区映射的结果对象；避免 effect 重复 setState 造成渲染循环 */
  const selectionResultKeyRef = useRef<DerivationResult | null>(null);

  const input = textState.text;
  const inputVersion = textState.revision;

  const compiled: CompiledGrammar = useMemo(
    () => compileGrammar(draft, draftVersion),
    [draft, draftVersion],
  );
  const tokenize = useMemo(() => tokenizeScalars(input, textState.identities), [input, textState.identities]);
  const tokens: InputToken[] = tokenize.ok ? tokenize.tokens : [];

  /** 旧结果 vs 当前修订：各自独立判定 */
  const stale =
    run.status !== 'idle' &&
    (run.runDraftVersion !== draftVersion || run.runTextRevision !== textState.revision);

  const textStale = run.status !== 'idle' && run.runTextRevision !== textState.revision;
  const draftStale = run.status !== 'idle' && run.runDraftVersion !== draftVersion;

  // ---- 版本化编辑 ----

  const recordEdit = useCallback((entry: Omit<EditHistoryEntry, 'at'>) => {
    setEditLog((prev) => [
      ...prev.slice(-99),
      { ...entry, at: new Date().toISOString().slice(11, 19) },
    ]);
  }, []);

  const setDraft = useCallback(
    (text: string) => {
      setDraftState(text);
      setDraftVersion((v) => v + 1); // 改规则：全部旧图表待建
      // 规则变了，旧森林不再复用；选区仍保留身份信息，待重新解析后核对资格
    },
    [],
  );

  const commitText = useCallback(
    (edit: TextEdit, kind: 'edit' | 'reset' = 'edit') => {
      const applied = applyTextEdit(textState, edit);
      if (!applied.ok) {
        setSaveMessage('编辑被拒绝：' + applied.error);
        return;
      }
      const prevResult = run.result ?? run.liveSnapshot;
      selectionResultKeyRef.current = null; // 文本改动后允许下一次结果再做一次映射
      setTextState(applied.state);
      setHistoryStack((h) =>
        pushHistory(h, applied.state, `${kind}：${edit.from}→${edit.to} + ${JSON.stringify(edit.insert)}`, edit),
      );
      setSelection((sel) => {
        const mapped = remapSelection(sel, prevResult, null, applied.removedIdentities);
        return mapped;
      });
      setSelectionRevision((v) => v + 1);
      recordEdit({
        revision: applied.state.revision,
        kind,
        from: edit.from,
        to: edit.to,
        insert: edit.insert,
        summary: `${kind === 'reset' ? '重置' : '编辑'} [${edit.from},${edit.to}) + ${JSON.stringify(
          edit.insert,
        )}（删除身份 ${applied.removedIdentities.length} 个）`,
      });
    },
    [textState, run.result, run.liveSnapshot, recordEdit],
  );

  const setInputRaw = useCallback(
    (text: string) => {
      const applied = retargetIdentityState(textState, text);
      if (!applied.ok) {
        setSaveMessage('输入被拒绝：' + applied.error);
        return;
      }
      const prevResult = run.result ?? run.liveSnapshot;
      setTextState(applied.state);
      setHistoryStack((h) => pushHistory(h, applied.state, '整串更新'));
      setSelection((sel) => remapSelection(sel, prevResult, null, applied.removedIdentities));
      setSelectionRevision((v) => v + 1);
      recordEdit({
        revision: applied.state.revision,
        kind: 'update',
        summary: `整串更新（删除身份 ${applied.removedIdentities.length} 个）`,
      });
    },
    [textState, run.result, run.liveSnapshot, recordEdit],
  );

  /**
   * 输入法合成：compositionstart 期间不提交；compositionend 才提交一次解析改动。
   * 提交时同样做旧版本校验（computeTextEdit 以旧文本核对范围）。
   */
  const beginCompose = useCallback(() => setComposing(true), []);
  const endCompose = useCallback(
    (text: string) => {
      setComposing(false);
      setInputRaw(text);
    },
    [setInputRaw],
  );

  /**
   * 撤销：恢复文本与稳定字符身份（边界身份随之复原）。
   * 重新解析仍按当前规则与恢复后边界核复用资格；绝不直接套用曾缓存的结果。
   */
  const undoText = useCallback(() => {
    setHistoryStack((h) => {
      const u = undoStack(h);
      if (!u) {
        setSaveMessage('没有可撤销的文本编辑');
        return h;
      }
      // 恢复后的身份状态直接接管（撤销不改规则）
      const restored = u.present.state;
      setTextState(restored);
      setSelection((sel) => ({ ...sel, nodeId: null, nodeKey: null, invalidated: true,
        invalidReason: '撤销改变了文本，选区按恢复后的边界重新核对（不直接沿用旧节点）' }));
      setSelectionRevision((v) => v + 1);
      recordEdit({
        revision: restored.revision,
        kind: 'reset',
        summary: '撤销恢复文本及字符身份（重新解析将再次核复用资格）',
      });
      return u;
    });
  }, [recordEdit]);

  const redoText = useCallback(() => {
    setHistoryStack((h) => {
      const r = redoStack(h);
      if (!r) {
        setSaveMessage('没有可重做的文本编辑');
        return h;
      }
      const restored = r.present.state;
      setTextState(restored);
      setSelection((sel) => ({ ...sel, nodeId: null, nodeKey: null, invalidated: true,
        invalidReason: '重做改变了文本，选区按恢复后的边界重新核对（不直接沿用旧节点）' }));
      setSelectionRevision((v) => v + 1);
      recordEdit({
        revision: restored.revision,
        kind: 'reset',
        summary: '重做恢复文本及字符身份（重新解析将再次核复用资格）',
      });
      return r;
    });
  }, [recordEdit]);

  const loadSample = useCallback((key: string) => {
    const s = SAMPLES[key];
    if (!s) return;
    setDraftState(s.draft);
    setDraftVersion((v) => v + 1);
    setTextState((prev) => {
      const applied = retargetIdentityState(prev, s.input);
      return applied.ok ? applied.state : initialIdentityState(s.input);
    });
    setRun(IDLE_RUN);
    runnerRef.current = null;
    lastSuccessfulRef.current = null;
    lastSuccessfulFingerprintRef.current = '';
    setStepping(false);
    setSelection(EMPTY_SELECTION);
    setSelectionRevision((v) => v + 1);
    setEditLog([]);
    setHistoryStack((h) => {
      const s = SAMPLES[key]!;
      void h;
      return createHistoryStack(initialIdentityState(s.input));
    });
  }, []);

  const discardRun = useCallback(() => {
    runnerRef.current = null;
    setStepping(false);
    setRun(IDLE_RUN);
    setSelection(EMPTY_SELECTION);
    setSelectionRevision((v) => v + 1);
  }, []);

  // ---- 运行 ----

  const startRunContext = useCallback(
    (mode: 'incremental' | 'full'): {
      ok: boolean;
      cancelToken?: CancelToken;
      snapshot?: GrammarSnapshot;
      fingerprint?: string;
    } => {
      if (!compiled.eligible || !compiled.grammar || !tokenize.ok) return { ok: false };
      runnerRef.current = null;
      const mySeq = ++runSeq.current;
      const snap = snapshotGrammar(compiled.grammar, draftVersion, draft);
      const fingerprint = grammarFingerprint(draft);
      const prevRun = run.status !== 'idle' && run.result ? run : null;
      prevRunRef.current = prevRun;
      setRun({
        runId: mySeq,
        runDraftVersion: draftVersion,
        runTextRevision: textState.revision,
        inputSnapshot: input,
        draftFingerprint: fingerprint,
        status: 'running',
        events: [],
        liveSnapshot: null,
        result: null,
        finiteInfo: null,
        grammarSnapshot: snap,
        mode,
        reuse: null,
        pending: false,
        priorRunId: prevRun?.runId ?? null,
      });
      return { ok: true, snapshot: snap, fingerprint };
    },
    [compiled, tokenize.ok, draftVersion, textState.revision, draft, input, run],
  );

  /** 增量解析选项：规则指纹变化时整座旧图表待建（不咨询缓存） */
  const incrementalOptions = useCallback(() => {
    const prevResult = lastSuccessfulRef.current;
    const grammarChanged = lastSuccessfulFingerprintRef.current !== grammarFingerprint(draft);
    // 只有“增量模式”才咨询旧缓存；首版无旧结果时按全量
    const canConsult = continuous && !!prevResult && !grammarChanged;
    return {
      incremental: canConsult,
      previous: canConsult ? prevResult : null,
      grammarChanged,
      textRevision: textState.revision,
      mode: canConsult ? ('incremental' as const) : ('full' as const),
    };
  }, [continuous, draft, textState.revision]);

  const runFull = useCallback(() => {
    const ctx = startRunContext(continuous ? 'incremental' : 'full');
    if (!ctx.ok || !compiled.grammar || !tokenize.ok) return;
    const incOpts = incrementalOptions();
    const parser = new ForestParser(compiled.grammar, tokenize.tokens, {
      budgetLimit: budgetLimit > 0 ? budgetLimit : 0,
      incremental: incOpts.incremental,
      previous: incOpts.previous,
      grammarChanged: incOpts.grammarChanged,
      textRevision: incOpts.textRevision,
    });
    const result = parser.runToEnd();
    const finiteInfo = result.rootId !== null ? computeFiniteInfo(result.nodes) : null;
    setStepping(false);
    const myRevision = textState.revision;
    const myDraft = draftVersion;
    setRun((prev) => {
      if (prev.runDraftVersion !== myDraft || prev.runTextRevision !== myRevision) {
        return prev; // 旧任务不能回填：编辑期间完成的运行丢弃
      }
      if (result.status === 'complete') {
        lastSuccessfulRef.current = result;
          lastSuccessfulFingerprintRef.current = grammarFingerprint(draft);
      }
      return {
        ...prev,
        status: result.status,
        events: result.events,
        liveSnapshot: null,
        result,
        finiteInfo,
        reuse: result.reuse,
        pending: result.status === 'running',
        priorRunId:
          result.status === 'complete' || result.status === 'cancelled'
            ? prev.priorRunId
            : prev.priorRunId,
      };
    });
  }, [
    startRunContext,
    compiled,
    tokenize,
    budgetLimit,
    draftVersion,
    textState.revision,
    continuous,
    incrementalOptions,
    draft,
  ]);

  const startStepping = useCallback(() => {
    const ctx = startRunContext(continuous ? 'incremental' : 'full');
    if (!ctx.ok || !compiled.grammar || !tokenize.ok) return;
    const incOpts = incrementalOptions();
    runnerRef.current = createStepRunner(compiled.grammar, tokenize.tokens, {
      budgetLimit: budgetLimit > 0 ? budgetLimit : 0,
      incremental: incOpts.incremental,
      previous: incOpts.previous,
      grammarChanged: incOpts.grammarChanged,
      textRevision: incOpts.textRevision,
    });
    setStepping(true);
    setRun((prev) => ({
      ...prev,
      status: 'running',
      reuse: liveReuseStats(incOpts.mode, incOpts.grammarChanged),
    }));
  }, [startRunContext, compiled, tokenize, budgetLimit, continuous, incrementalOptions]);

  const pullSnapshot = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    const snap = r.handle.snapshot();
    setRun((prev) =>
      prev.status === 'running' ? { ...prev, liveSnapshot: snap, events: snap ? snap.events : prev.events } : prev,
    );
  }, []);

  const stepOnce = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    const out = r.handle.next();
    if (out.done) {
      const result = r.getResult();
      const info = r.getFiniteInfo();
      runnerRef.current = null;
      setStepping(false);
      if (result?.status === 'complete') {
        lastSuccessfulRef.current = result;
        lastSuccessfulFingerprintRef.current = grammarFingerprint(draft);
      }
      setRun((prev) => ({
        ...prev,
        status: result?.status ?? 'complete',
        result,
        finiteInfo: info,
        liveSnapshot: null,
        events: result?.events ?? prev.events,
        reuse: result?.reuse ?? prev.reuse,
      }));
    } else {
      pullSnapshot();
    }
  }, [pullSnapshot, textState.revision, draft]);

  const drainToEnd = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    let guard = 0;
    while (guard++ < 1_000_000) {
      if (r.handle.next().done) break;
    }
    const result = r.getResult();
    const info = r.getFiniteInfo();
    runnerRef.current = null;
    setStepping(false);
    if (result?.status === 'complete') {
      lastSuccessfulRef.current = result;
      lastSuccessfulFingerprintRef.current = grammarFingerprint(draft);
    }
    setRun((prev) => ({
      ...prev,
      status: result?.status ?? 'complete',
      result,
      finiteInfo: info,
      liveSnapshot: null,
      events: result?.events ?? prev.events,
      reuse: result?.reuse ?? prev.reuse,
    }));
  }, [textState.revision, draft]);

  const cancelRun = useCallback(() => {
    const r = runnerRef.current;
    if (r) {
      r.handle.cancel();
      let guard = 0;
      while (guard++ < 1_000_000) {
        if (r.handle.next().done) break;
      }
      const result = r.getResult();
      const info = r.getFiniteInfo();
      runnerRef.current = null;
      setStepping(false);
      setRun((prev) => ({
        ...prev,
        status: 'cancelled',
        result,
        finiteInfo: info,
        liveSnapshot: null,
        events: result?.events ?? prev.events,
        reuse: result?.reuse ?? prev.reuse,
      }));
    } else {
      setStepping(false);
      setRun((prev) => (prev.status === 'running' ? { ...prev, status: 'cancelled' } : prev));
    }
  }, []);

  // ---- 持续编辑解析模式：提交改动后自动重解析（合成结束才提交） ----
  // 从头解析一轮：每步只处理一个事件，保持界面可响应；过期修订直接丢弃。

  const lastTriggeredRef = useRef('');
  const startRunCtxRef = useRef(startRunContext);
  startRunCtxRef.current = startRunContext;
  const incOptsRef = useRef(incrementalOptions);
  incOptsRef.current = incrementalOptions;
  const budgetRef = useRef(budgetLimit);
  budgetRef.current = budgetLimit;
  const pumpRef = useRef<{ handle: StepHandle; getResult: () => DerivationResult | null; getFiniteInfo: () => FiniteInfo | null } | null>(null);
  const pumpSeq = useRef(0);

  const pumpStep = useCallback(() => {
    const r = pumpRef.current;
    if (!r) return false;
    const out = r.handle.next();
    if (out.done) {
      pumpRef.current = null;
      const result = r.getResult();
      const info = r.getFiniteInfo();
      setStepping(false);
      setRun((prev) => {
        if (prev.status !== 'running') return prev;
        if (result?.status === 'complete') {
          lastSuccessfulRef.current = result;
          lastSuccessfulFingerprintRef.current = grammarFingerprint(draftRef.current);
        }
        return {
          ...prev,
          status: result?.status ?? 'complete',
          result,
          finiteInfo: info,
          liveSnapshot: null,
          events: result?.events ?? prev.events,
          reuse: result?.reuse ?? prev.reuse,
          pending: false,
        };
      });
      return false;
    }
    const snap = r.handle.snapshot();
    setRun((prev) =>
      prev.status === 'running'
        ? { ...prev, liveSnapshot: snap, events: snap ? snap.events : prev.events }
        : prev,
    );
    return true;
  }, []);

  useEffect(() => {
    if (!continuous) return;
    if (!compiled.eligible || !compiled.grammar || !tokenize.ok) return;
    const triggerKey = `${draftVersion}|${textState.revision}`;
    if (lastTriggeredRef.current === triggerKey) return;
    // 取消尚未跑完的上一轮
    pumpRef.current = null;
    const mySeq = ++pumpSeq.current;
    const ctx = startRunCtxRef.current('incremental');
    if (!ctx.ok || !compiled.grammar || !tokenize.ok) return;
    const incOpts = incOptsRef.current();
    pumpRef.current = createStepRunner(compiled.grammar, tokenize.tokens, {
      budgetLimit: budgetRef.current > 0 ? budgetRef.current : 0,
      incremental: incOpts.incremental,
      previous: incOpts.previous,
      grammarChanged: incOpts.grammarChanged,
      textRevision: incOpts.textRevision,
    });
    lastTriggeredRef.current = triggerKey;
    setStepping(true);
    setRun((prev) => ({ ...prev, status: 'running', reuse: liveReuseStats(incOpts.mode, incOpts.grammarChanged) }));

    let alive = true;
    const tick = () => {
      if (!alive || pumpSeq.current !== mySeq) return;
      const more = pumpStep();
      if (more && pumpSeq.current === mySeq) {
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continuous, textState.revision, draftVersion, compiled.eligible, compiled.grammar, tokenize.ok]);

  const runFullRef = useRef(runFull);
  runFullRef.current = runFull;

  // ---- 高亮联动 ----

  const selectProduction = useCallback(
    (productionId: string | null, nodeId: number | null = null) => {
      if (!productionId && nodeId === null) {
        setSelection(EMPTY_SELECTION);
        setSelectionRevision((v) => v + 1);
        return;
      }
      const pool = run.result ?? run.liveSnapshot;
      const node = nodeId !== null && pool ? pool.nodes[nodeId] : null;
      const key = node ? node.key : null;
      setSelection({
        productionId,
        nodeId,
        nodeKey: key,
        textRevision: textState.revision,
        invalidated: false,
        invalidReason: null,
        inspectKey: key,
      });
      setSelectionRevision((v) => v + 1);
    },
    [run, textState.revision],
  );

  /**
   * 选区映射：运行完成后把选区按稳定身份键映射到新森林的真实存活节点；
   * 这里通过 effect 做，且仅在结果/节点键变化时触发，避免 setState 驱动渲染死循环。
   */
  useEffect(() => {
    const result = run.result;
    if (!result) return;
    if (selectionResultKeyRef.current === result) return;
    selectionResultKeyRef.current = result;
    if (!selection.productionId && selection.nodeId === null) return;
    setSelection((sel) => {
      const mapped = remapSelection(sel, null, result, []);
      if (
        mapped.nodeId === sel.nodeId &&
        mapped.invalidated === sel.invalidated &&
        mapped.nodeKey === sel.nodeKey
      ) {
        return sel; // 无变化时返回同一对象，React 跳过重渲染
      }
      return mapped;
    });
  }, [run.result, selection]);

  const highlight: Highlight = useMemo(() => {
    const ranges: [number, number][] = [];
    const pool = run.result ?? run.liveSnapshot;
    if (selection.productionId && pool) {
      for (const n of pool.nodes) {
        if (n.kind === 'packed' && n.productionId === selection.productionId) {
          const owner = pool.nodes[n.ownerSymbolId];
          if (owner && owner.kind === 'symbol') ranges.push([owner.start, owner.end]);
        }
      }
    }
    return {
      productionId: selection.invalidated ? null : selection.productionId,
      nodeId: selection.invalidated ? null : selection.nodeId,
      ranges: selection.invalidated ? [] : ranges,
      inspectKey: selection.inspectKey,
    };
  }, [run.result, run.liveSnapshot, selection]);

  // ---- 有限树展开（派生值用 useMemo，不引入 setState→渲染循环） ----

  const currentTreeCount = run.result?.finiteTreeCount ?? 0n;
  const extraction = useMemo<TreeExtraction | null>(() => {
    if (!run.result || run.result.rootId === null || !run.finiteInfo || !tokenize.ok) return null;
    let rank: bigint;
    try {
      rank = BigInt(rankText || '0');
    } catch {
      return null;
    }
    if (rank < 0n || rank >= run.result.finiteTreeCount) return null;
    return unrankTree(run.result.rootId, run.result.nodes, rank, run.finiteInfo, tokenize.tokens);
  }, [run.result, run.finiteInfo, rankText, tokenize]);

  // ---- IndexedDB 持久化 ----

  const refreshHistory = useCallback(async () => {
    try {
      setHistory(await experimentsDB.list());
    } catch {
      setHistory([]);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    experimentsDB
      .list()
      .then((rows) => {
        if (alive) setHistory(rows);
      })
      .catch(() => {
        if (alive) setHistory([]);
      });
    experimentsDB
      .listAllRuns()
      .then((rows) => {
        if (alive) setStoredRuns(rows);
      })
      .catch(() => {
        if (alive) setStoredRuns([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const saveExperiment = useCallback(async () => {
    const rec: ExperimentRecord = {
      id: experimentId,
      name: experimentName,
      draft,
      input,
      draftVersion,
      inputVersion,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await experimentsDB.put(rec);
    await refreshHistory();
    setSaveMessage(`实验 “${experimentName}” 已存入 IndexedDB（${rec.updatedAt.slice(11, 19)}）`);
  }, [experimentId, experimentName, draft, input, draftVersion, inputVersion, refreshHistory]);

  const saveCurrentRun = useCallback(async () => {
    if (!run.result || !run.grammarSnapshot) {
      setSaveMessage('当前没有可保存的已完成/已停止运行');
      return;
    }
    const id = `run-${run.runId}-${Date.now().toString(36)}`;
    const stored: StoredRun = {
      id,
      experimentId,
      createdAt: new Date().toISOString(),
      draftVersion: run.runDraftVersion,
      inputVersion: run.runTextRevision,
      draftSnapshot: draft,
      inputSnapshot: run.inputSnapshot,
      grammarSnapshot: run.grammarSnapshot,
      result: run.result,
    };
    await experimentsDB.saveRun(stored);
    setSavedRunIds((prev) => [...prev, id]);
    setStoredRuns(await experimentsDB.listAllRuns());
    setSaveMessage(`运行留档已保存（绑定输入 ${run.inputSnapshot.length} 个 UTF-16 码元，不会回填新文本）`);
  }, [run, experimentId, draft]);

  /** 恢复留档：用留档自带的文法/输入快照复位版本，并还原其森林（不重放旧任务到新文本） */
  const restoreRun = useCallback(async (runId: string) => {
    const stored = await experimentsDB.loadRun(runId);
    if (!stored) {
      setSaveMessage('该运行留档已不存在');
      return;
    }
    const mySeq = ++runSeq.current;
    runnerRef.current = null;
    setStepping(false);
    setDraftState(stored.draftSnapshot);
    setDraftVersion(stored.draftVersion);
    const applied = retargetIdentityState(textState, stored.inputSnapshot);
    const restoredText = applied.ok ? applied.state : initialIdentityState(stored.inputSnapshot);
    setTextState(restoredText);
    const finiteInfo = stored.result.rootId !== null ? computeFiniteInfo(stored.result.nodes) : null;
    setRun({
      runId: mySeq,
      runDraftVersion: stored.draftVersion,
      runTextRevision: restoredText.revision, // 森林来自留档快照，文本修订为快照复原后的版本
      inputSnapshot: stored.inputSnapshot,
      draftFingerprint: stored.grammarSnapshot.draftFingerprint,
      status: stored.result.status,
      events: stored.result.events,
      liveSnapshot: null,
      result: stored.result,
      finiteInfo,
      grammarSnapshot: stored.grammarSnapshot,
      mode: 'full',
      reuse: stored.result.reuse ?? null,
      pending: false,
      priorRunId: null,
    });
    lastSuccessfulRef.current = null;
    lastSuccessfulFingerprintRef.current = '';
    setSelection(EMPTY_SELECTION);
    setSelectionRevision((v) => v + 1);
    setSaveMessage(`已恢复运行留档 ${runId}：文法与输入均复位为该任务启动时的快照；重新解析会按当前修订核资格`);
  }, [textState]);

  return {
    experimentId,
    experimentName,
    setExperimentName,
    draft,
    setDraft,
    input,
    setInput: setInputRaw,
    textState,
    commitText,
    beginCompose,
    endCompose,
    composing,
    draftVersion,
    inputVersion,
    budgetLimit,
    setBudgetLimit,
    compiled,
    tokenize,
    tokens,
    run,
    stale,
    textStale,
    draftStale,
    stepping,
    highlight,
    selection,
    selectionRevision,
    selectProduction,
    rankText,
    setRankText: (v: string) => setRankText(v),
    extraction,
    currentTreeCount,
    runFull,
    startStepping,
    stepOnce,
    drainToEnd,
    cancelRun,
    discardRun,
    loadSample,
    history,
    refreshHistory,
    storedRuns,
    restoreRun,
    saveExperiment,
    saveCurrentRun,
    savedRunIds,
    saveMessage,
    continuous,
    setContinuous,
    editLog,
    undoText,
    redoText,
    canUndo: historyStack.past.length > 0,
    canRedo: historyStack.future.length > 0,
    lastSuccessfulResult: lastSuccessfulRef,
  };
}

export type Workbench = ReturnType<typeof useWorkbench>;
