import { describe, expect, it } from 'vitest';
import { compileGrammar } from './compiler';
import { ForestParser } from './parser';
import {
  applyTextEdit,
  computeTextEdit,
  initialIdentityState,
  retargetIdentityState,
  tokenizeScalars,
  type TextIdentityState,
  type TextEdit,
} from './tokens';
import { diffForestEdges, normalizedForestEdges } from './incremental';
import { computeFiniteInfo, unrankTree } from './tree';
import { buildProjectFile, parseProjectFile, safeParse, safeStringify } from './serialize';
import type { DerivationResult } from './types';

// 递归括号列表文法：
//   L -> ε | I | L "," I
//   I -> "a" | "(" L ")"
// 终结符均展开为实际单字符：, ( ) a
const LIST_DRAFT = `
NT: L, I
START: L
#nil L ->
#single L -> I
#cons L -> L "," I
#item I -> "a"
#paren I -> "(" L ")"
`;

function reference(
  draft: string,
  text: string,
  revision = 1,
  identities?: number[],
): DerivationResult {
  const c = compileGrammar(draft, revision);
  if (!c.eligible || !c.grammar) throw new Error('文法不可编译：' + JSON.stringify(c.diagnostics));
  const tz = tokenizeScalars(text, identities);
  if (!tz.ok) throw new Error(tz.error.message);
  return new ForestParser(c.grammar, tz.tokens, { textRevision: revision }).runToEnd();
}

function incremental(
  draft: string,
  state: TextIdentityState,
  prev: DerivationResult,
  opts: { grammarChanged?: boolean; diffRevision: number },
): { result: DerivationResult } {
  const c = compileGrammar(draft, 1);
  if (!c.eligible || !c.grammar) throw new Error('文法不可编译');
  const tz = tokenizeScalars(state.text, state.identities);
  if (!tz.ok) throw new Error(tz.error.message);
  const result = new ForestParser(c.grammar, tz.tokens, {
    incremental: true,
    previous: prev,
    grammarChanged: opts.grammarChanged ?? false,
    textRevision: opts.diffRevision,
  }).runToEnd();
  return { result };
}

function editAndReparse(
  draft: string,
  state: TextIdentityState,
  prev: DerivationResult,
  edit: TextEdit,
  revision: number,
  grammarChanged = false,
) {
  const applied = applyTextEdit(state, edit);
  if (!applied.ok) throw new Error(applied.error);
  const referenceResult = reference(draft, applied.state.text, revision, applied.state.identities);
  const { result } = incremental(draft, applied.state, prev, {
    grammarChanged,
    diffRevision: revision,
  });
  return { state: applied.state, removed: applied.removedIdentities, referenceResult, result, text: applied.state.text };
}

/** 参考全文重建 → 接受性与规范化边集合（不是单棵选树） */
function edgeStrings(r: DerivationResult): string[] {
  return normalizedForestEdges(r)
    .map((e) => `${e.kind}|${e.label}|${e.boundary[0]}|${e.boundary[1]}`)
    .sort();
}

/** 参考全文重建 → 接受性 + 规范化森林边集合（不是只比较一棵选树） */
function expectEquivalent(referenceResult: DerivationResult, inc: DerivationResult) {
  expect(inc.accepted).toBe(referenceResult.accepted);
  expect(inc.tokenCount).toBe(referenceResult.tokenCount);
  expect(inc.finiteTreeCount).toBe(referenceResult.finiteTreeCount);
  const a = edgeStrings(inc);
  const b = edgeStrings(referenceResult);
  const aset = new Set(a);
  const bset = new Set(b);
  const onlyA = a.filter((x) => !bset.has(x)).slice(0, 3);
  const onlyB = b.filter((x) => !aset.has(x)).slice(0, 3);
  expect({ onlyInIncremental: onlyA, onlyInReference: onlyB }).toEqual({
    onlyInIncremental: [],
    onlyInReference: [],
  });
}

const LIST_INPUT = "(" + Array.from({ length: 200 }, () => "a").join(",") + ")";

describe('文本编辑与稳定字符身份', () => {
  it('编辑以旧文本码点半开范围 + 插入串表示，未改前段/后段保持身份', () => {
    const s0 = initialIdentityState('abc');
    const applied = applyTextEdit(s0, { from: 1, to: 2, insert: 'X' });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.state.text).toBe('aXc');
    expect(applied.state.identities).toEqual([0, 3, 2]);
    expect(applied.removedIdentities).toEqual([1]);
    // 旧版本校验：越界范围必须拒绝
    expect(applyTextEdit(s0, { from: 0, to: 9, insert: 'z' }).ok).toBe(false);
  });

  it('表情按标量整体处理：编辑边界不拆代理对，插入表情获得新身份', () => {
    const s0 = initialIdentityState('😀👍');
    const applied = applyTextEdit(s0, { from: 1, to: 1, insert: '😀' });
    if (!applied.ok) throw new Error('不应失败');
    expect(applied.state.text).toBe('😀😀👍');
    expect(applied.state.identities).toEqual([0, 2, 1]);
    expect(tokenizeScalars(applied.state.text).ok).toBe(true);
  });

  it('纯插入/空串插入/跨段删除都可表达且身份正确', () => {
    const s0 = initialIdentityState('abcdef');
    // 纯插入
    const ins = applyTextEdit(s0, { from: 2, to: 2, insert: 'XY' });
    if (!ins.ok) throw new Error();
    expect(ins.state.text).toBe('abXYcdef');
    expect(ins.state.identities).toEqual([0, 1, 6, 7, 2, 3, 4, 5]);
    // 跨段删除
    const del = applyTextEdit(s0, { from: 1, to: 4, insert: '' });
    if (!del.ok) throw new Error();
    expect(del.state.text).toBe('aef');
    expect(del.state.identities).toEqual([0, 4, 5]);
    expect(del.removedIdentities).toEqual([1, 2, 3]);
    // 空串编辑保持文本与身份
    const noop = applyTextEdit(s0, { from: 3, to: 3, insert: '' });
    if (!noop.ok) throw new Error();
    expect(noop.state.text).toBe('abcdef');
    expect(noop.state.identities).toEqual(s0.identities);
  });

  it('retargetIdentityState 等价于一次编辑且保留未改身份', () => {
    const s0 = initialIdentityState('abc');
    const s1 = retargetIdentityState(s0, 'abXc');
    if (!s1.ok) throw new Error();
    expect(s1.state.identities).toEqual([0, 1, 3, 2]);
  });
});

describe('增量解析：递归括号列表（200 个 a）', () => {
  // 版本 A：初始列表
  const stateA = initialIdentityState(LIST_INPUT);
  const refA = reference(LIST_DRAFT, LIST_INPUT, 1);

  it('初始版整串接受并得到共享森林', () => {
    expect(refA.accepted).toBe(true);
    const syms = refA.nodes.filter((n) => n.kind === 'symbol');
    expect(syms.length).toBeGreaterThan(0);
  });

  // 版本 B：把末个 a 换成「括号 a」："a" -> "(a)"
  // 末个 a 位于下标 length-2（最后一个是右括号）
  const lastAEdit = { from: LIST_INPUT.length - 2, to: LIST_INPUT.length - 1, insert: '(a)' };
  const B = editAndReparse(LIST_DRAFT, stateA, refA, lastAEdit as TextEdit, 2);
  // 版本 C：再删除最前的开括号
  const C = editAndReparse(
    LIST_DRAFT,
    B.state,
    B.result,
    { from: 0, to: 1, insert: '' },
    3,
  );

  it('A→B（末个 a 换括号 a）：接受性与规范化森林边集合与隔离全算一致', () => {
    expect(B.text).toBe('(' + Array.from({ length: 199 }, () => 'a').join(',') + ',(a))');
    expectEquivalent(B.referenceResult, B.result);
    // 大量可保结构：确实发生复用，且复用节点带已核的依赖资格
    expect(B.result.reuse.reusedSymbol + B.result.reuse.reusedPacked).toBeGreaterThan(0);
    const reused = B.result.nodes.filter((n) => n.provenance.origin === 'reused');
    expect(reused.every((n) => n.provenance.validated)).toBe(true);
  });

  it('B→C（删最前开括号）：可能影响整串；接受性及边集合仍与隔离全算一致', () => {
    expectEquivalent(C.referenceResult, C.result);
    // 删掉开括号后整串应被拒绝（括号不配对）
    expect(C.result.accepted).toBe(false);
    expect(C.referenceResult.accepted).toBe(false);
    // 不允许为了固定局部范围而谎称小改动必快：失效访问如实记录
    expect(C.result.reuse.mode).toBe('incremental');
  });

  it('差异只指出真正变化的结构：B→C 大量旧边被删除而非原样残留', () => {
    const diff = diffForestEdges(B.result, C.result);
    expect(diff.removed.length).toBeGreaterThan(0);
    // 旧完整树不能残留成合法结果：C 的森林边缘与参考一致（刚才断言）
    void diff;
  });

  it('跨删除/插入边界或依赖失效的项必须传播失效，不能长度相同就套旧跨度', () => {
    // 较小的等长替换用例：把第一个 a 换成 b（文本长度不变）→ 边界/内部身份已改，不得复用
    const small = '(' + Array.from({ length: 40 }, () => 'a').join(',') + ')';
    const sState = initialIdentityState(small);
    const sPrev = reference(LIST_DRAFT, small, 1);
    const sameLength = editAndReparse(
      LIST_DRAFT,
      sState,
      sPrev,
      { from: 1, to: 2, insert: 'b' },
      4,
    );
    expect(sameLength.text.length).toBe(small.length);
    expect(sameLength.result.reuse.invalidatedVisits).toBeGreaterThan(0);
    // 身份变了 → 规范化边集合与参考一致（参考必然不共享被替换字符的旧身份）
    expect(edgeStrings(sameLength.result)).toEqual(edgeStrings(sameLength.referenceResult));
  });

  it('规则修改先使全部图表待建，不咨询旧缓存', () => {
    const draft2 = LIST_DRAFT.replace('#item I -> "a"', '#item I -> "b"');
    const c2 = compileGrammar(draft2, 1);
    if (!c2.grammar) throw new Error('无文法');
    // 保持输入同长度同内容身份，但规则变了
    const tz = tokenizeScalars(B.state.text, B.state.identities);
    if (!tz.ok) throw new Error();
    const result = new ForestParser(c2.grammar, tz.tokens, {
      incremental: true,
      previous: B.result,
      grammarChanged: true,
      textRevision: 5,
    }).runToEnd();
    expect(result.reuse.mode).toBe('incremental');
    expect(result.reuse.consultedCache).toBe(false);
    expect(result.reuse.reusedSymbol + result.reuse.reusedPacked + result.reuse.reusedTerminal).toBe(0);
    expect(result.reuse.grammarChanged).toBe(true);
  });

  it('全重建不把旧缓存说成已复用，且计数如实', () => {
    const r = reference(LIST_DRAFT, B.text, 6);
    expect(r.reuse.mode).toBe('full');
    expect(r.reuse.consultedCache).toBe(false);
    expect(r.reuse.reusedSymbol).toBe(0);
    expect(r.reuse.reusedPacked).toBe(0);
    expect(r.reuse.reusedTerminal).toBe(0);
    expect(r.reuse.createdSymbol).toBe(r.stats.symbolNodes);
    expect(r.reuse.createdPacked).toBe(r.stats.packedNodes);
    expect(r.reuse.createdTerminal).toBe(r.stats.terminalNodes);
    expect(r.reuse.residentDependencyEdges).toBeGreaterThan(0);
  });
});

describe('其他编辑边界与全重建', () => {
  it('空串插入（纯插入点）不改变原字符身份，只新增身份', () => {
    const s0 = initialIdentityState(LIST_INPUT.slice(0, 20));
    const applied = applyTextEdit(s0, { from: 5, to: 5, insert: '' });
    if (!applied.ok) throw new Error();
    expect(applied.state.text).toBe(s0.text);
    expect(applied.state.identities).toEqual(s0.identities);
    expect(applied.state.revision).toBe(s0.revision + 1);
  });

  it('快速连改：依次应用多次编辑后身份只增不减，未改字符保持身份', () => {
    let st = initialIdentityState('a,b,c');
    const baseIdentities = st.identities.slice();
    for (let k = 0; k < 5; k++) {
      const r = applyTextEdit(st, { from: 1, to: 1, insert: 'x' });
      if (!r.ok) throw new Error(r.error);
      st = r.state;
    }
    expect(st.text).toBe('axxxxx,b,c');
    expect(st.nextIdentity).toBeGreaterThan(5);
    // 原未改字符身份仍在
    const kept = st.identities.filter((id) => baseIdentities.includes(id));
    expect(kept).toEqual(baseIdentities);
  });

  it('全重建（读回）森林叶序列必须完全还原当前输入（含表情与括号）', () => {
    const text = '😀(a,a)👍';
    const draft = LIST_DRAFT.replace('#item I -> "a"', '#item I -> "a"');
    const r = reference(draft, '');
    void r;
    // 用含表情的 grammar 验证还原
    const g = `
NT: S
START: S
#cat S -> S S
#e S -> "😀"
#p S -> "(" S ")"
#t S -> "👍"
#comma S -> ","
#a S -> "a"
`;
    const rr = reference(g, text);
    expect(rr.accepted).toBe(true);
    expect(rr.rootId).not.toBeNull();
    const tz = tokenizeScalars(text);
    if (!tz.ok) throw new Error();
    const info = computeFiniteInfo(rr.nodes);
    for (let rank = 0n; rank < rr.finiteTreeCount && rank < 10n; rank++) {
      const ext = unrankTree(rr.rootId!, rr.nodes, rank, info, tz.tokens);
      expect(ext.reconstructed).toBe(text);
      expect(ext.reconstructMatchesRoot).toBe(true);
    }
  });

  it('工程 JSON 往返：保存含当前稿与编辑历史，重开后全量重建得到相同结论', () => {
    const draft = LIST_DRAFT;
    const small = '(' + Array.from({ length: 15 }, () => 'a').join(',') + ')';
    const st = initialIdentityState(small);
    const edit = applyTextEdit(st, { from: small.length - 2, to: small.length - 1, insert: '(a)' });
    if (!edit.ok) throw new Error();
    const file = buildProjectFile('t', draft, edit.state.text, 'now', [
      { revision: 1, kind: 'update', summary: 'init', at: '00:00:00' },
      { revision: 2, kind: 'edit', from: small.length - 2, to: small.length - 1, insert: '(a)', summary: 'x', at: '00:00:01' },
    ], edit.state.revision);
    const back = parseProjectFile(safeParse(safeStringify(file)));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.file.draft).toBe(draft);
    expect(back.file.input).toBe(edit.state.text);
    expect(back.file.editHistory.length).toBe(2);
    // 读回后全量重建（不要求存内部缓存）
    const rebuilt = reference(back.file.draft, back.file.input, back.file.textRevision);
    expect(rebuilt.accepted).toBe(true);
    expect(rebuilt.reuse.mode).toBe('full');
    expect(rebuilt.reuse.reusedPacked).toBe(0);
  });

  it('computeTextEdit 对整串替换亦可用（不拆表情）', () => {
    const e = computeTextEdit('😀👍', '😀😀👍');
    expect(e.from).toBe(1);
    expect(e.to).toBe(1);
    expect(e.insert).toBe('😀');
  });
});
