import type {
  CoverageCell,
  CycleInfo,
  DerivationResult,
  ForestNode,
  ForestPackedNode,
  ForestSymbolNode,
  ForestTerminalNode,
  Grammar,
  IncrementalStats,
  InputToken,
  ParseFailure,
  ParseStats,
  Production,
  StepEvent,
} from './types';
import { indexPreviousForest, packedKey, spanBoundary, symbolKey, terminalKey, type PreviousForestIndex } from './incremental';

export interface CancelToken {
  cancelled: boolean;
}

export interface ParseOptions {
  budgetLimit?: number; // 0 / 缺省 = 不限
  maxFailures?: number;
  maxEvents?: number;
  cancel?: CancelToken;
  /** 增量模式：解析完成后与旧森林按身份键比对，复用合法节点；缺省为全量重建 */
  incremental?: boolean;
  /** 旧版完整结果（复用来源） */
  previous?: DerivationResult | null;
  /** 规则指纹是否较上一版发生变化（变化则整座旧图表待建，不咨询缓存） */
  grammarChanged?: boolean;
  /** 本次运行绑定的文本修订号 */
  textRevision?: number;
}

interface RHSMatch {
  end: number;
  children: number[];
}

const TREE_COUNT_CAP = 1_000_000n;

/**
 * 按区间长度自底向上的闭包解析器（生成器版，支持单步驱动）。
 * 只保存“已完成符号跨度 + 共享备选（packed 节点）”，不保留预测/等待表。
 * 每个跨度上对同跨度符号与递归依赖反复求闭包，直到一轮不再新增任何备选；
 * 零长度跨度（空串/空推导环）在最前一波统一求不动点。
 * 输出有限的带环共享推导森林，环边显式标注，绝不递归展开。
 *
 * 增量模式：全串重建后在末尾按稳定身份键与旧森林比对，
 * 只有字符 identity 未变、规则版本未变、依赖键链完整的节点才标记为复用；
 * 跨越删除/插入边界、依赖零长闭包变化或依赖失效的节点一律新建，并计入失效访问。
 */
export class ForestParser {
  private readonly grammar: Grammar;
  private readonly tokens: InputToken[];
  private readonly n: number;
  private readonly opts: Required<ParseOptions>;
  private readonly cancel: CancelToken;

  private nodes: ForestNode[] = [];
  private symbolIntern = new Map<string, number>(); // sym|s|e -> nodeId
  private packedIntern = new Map<string, number>(); // owner|prod|splits -> nodeId
  private terminalByToken = new Map<number, number>();
  private byStart = new Map<number, Map<string, number[]>>();
  private processedSpans = new Set<string>();

  private pending: StepEvent[] = [];
  private eventLog: StepEvent[] = [];
  private failures: ParseFailure[] = [];
  private failureKeys = new Set<string>();
  private stats: ParseStats;
  private seq = 0;
  private roundMemo = new Map<string, RHSMatch[]>();
  private predictSeen = new Set<string>();

  // ---- 增量复用状态 ----
  private readonly incremental: boolean;
  private readonly grammarChanged: boolean;
  private readonly textRevision: number;
  private prevIndex: PreviousForestIndex | null = null;
  private previous: DerivationResult | null = null;
  private reuse: IncrementalStats;
  private requestedIncremental = false;
  private reusedKeySet = new Set<string>();
  /** 记录哪些节点 id 曾写入 newKeyToId（便于按身份键回溯） */
  private setKeyStore = new Set<number>();

  constructor(grammar: Grammar, tokens: InputToken[], opts: ParseOptions = {}) {
    this.grammar = grammar;
    this.tokens = tokens;
    this.n = tokens.length;
    this.cancel = opts.cancel ?? { cancelled: false };
    this.opts = {
      budgetLimit: opts.budgetLimit ?? 0,
      maxFailures: opts.maxFailures ?? 200,
      maxEvents: opts.maxEvents ?? 6000,
      cancel: this.cancel,
      incremental: opts.incremental ?? false,
      previous: opts.previous ?? null,
      grammarChanged: opts.grammarChanged ?? false,
      textRevision: opts.textRevision ?? 0,
    };
    this.grammarChanged = opts.grammarChanged === true;
    this.textRevision = opts.textRevision ?? 0;
    this.incremental =
      opts.incremental === true && !!opts.previous && !this.grammarChanged;
    this.requestedIncremental = opts.incremental === true && !!opts.previous;
    // 复用统计在全新构造时清零：每次解析必须从零记录新建/复用/失效/常驻依赖
    void 0;
    if (this.incremental && opts.previous) {
      this.previous = opts.previous;
      this.prevIndex = indexPreviousForest(opts.previous);
    }
    this.reuse = {
      mode: this.requestedIncremental ? 'incremental' : 'full',
      grammarChanged: this.grammarChanged,
      consultedCache: false,
      createdSymbol: 0,
      createdPacked: 0,
      createdTerminal: 0,
      reusedSymbol: 0,
      reusedPacked: 0,
      reusedTerminal: 0,
      invalidatedVisits: 0,
      residentDependencyEdges: 0,
      reusedKeys: [],
    };
    this.stats = {
      budgetUsed: 0,
      budgetLimit: this.opts.budgetLimit,
      spanAttempts: 0,
      closureRounds: 0,
      predictEvents: 0,
      completeEvents: 0,
      symbolNodes: 0,
      packedNodes: 0,
      terminalNodes: 0,
      failuresTruncated: false,
    };
  }

  /** 驱动方式：for await/of 逐个取事件，done 后取 DerivationResult */
  *parse(): Generator<StepEvent, DerivationResult> {
    let status: DerivationResult['status'] = 'complete';

    for (const tok of this.tokens) {
      this.internTerminal(tok);
    }

    if (this.incremental) {
      this.seedFromPrevious();
    }

    outer: for (let len = 0; len <= this.n; len++) {
      for (let s = 0; s + len <= this.n; s++) {
        const e = s + len;
        if (this.cancel.cancelled) {
          status = 'cancelled';
          this.emit({
            kind: 'cancelled',
            start: s,
            end: e,
            message: '用户取消解析，已发现的部分森林保留',
          });
          yield* this.drain();
          break outer;
        }
        this.emit({ kind: 'span-start', start: s, end: e });
        const converged = yield* this.closureSpan(s, e);
        if (converged === 'budget' || converged === 'unsettled') {
          status = 'incomplete';
          this.emit({
            kind: 'budget',
            start: s,
            end: e,
            message:
              converged === 'budget'
                ? `计算预算 ${this.opts.budgetLimit} 用尽：仅表示尚未算完，不代表输入被拒绝`
                : `跨度 [${s},${e}) 闭包未在安全轮数内收敛：仅表示尚未算完，不代表输入被拒绝`,
          });
          yield* this.drain();
          break outer;
        }
        this.processedSpans.add(`${s}|${e}`);
        this.emit({ kind: 'span-done', start: s, end: e });
        yield* this.drain();
      }
      if (status !== 'complete') break;
    }

    const rootId = this.symbolIntern.get(`${this.grammar.startSymbol}|0|${this.n}`) ?? null;
    const accepted = rootId !== null;
    const cycles = this.findCycles(rootId);
    const counting = this.countTrees(rootId);
    const coverage = this.buildCoverage();

    if (!accepted && status === 'complete') {
      this.addFailure({
        productionId: '(start)',
        start: 0,
        end: this.n,
        rhsIndex: -1,
        message: `起始符 ${this.grammar.startSymbol} 无法覆盖整个输入 [0,${this.n})，输入被拒绝`,
      });
    }
    this.emit({ kind: 'done', message: accepted ? '整串接受，森林已构造' : '本轮计算结束' });
    yield* this.drain();

    this.classifyReuse();

    return {
      status,
      nodes: this.nodes,
      rootId,
      accepted,
      finiteTreeCount: counting.finite,
      finiteTreeCountCapped: counting.capped,
      infiniteDerivations: cycles.length > 0,
      cycles,
      failures: this.failures,
      coverage,
      stats: this.stats,
      tokenCount: this.n,
      events: this.eventLog,
      reuse: this.reuse,
    };
  }

  /** 一次性跑完（测试与“读回重算”用） */
  runToEnd(): DerivationResult {
    const gen = this.parse();
    let next = gen.next();
    while (!next.done) next = gen.next();
    return next.value;
  }

  /** 单步过程中的实时快照：已驻留节点、事件、失败、统计、已处理跨度 */
  snapshot(): {
    nodes: ForestNode[];
    events: StepEvent[];
    failures: ParseFailure[];
    stats: ParseStats;
    processedSpans: { start: number; end: number }[];
    rootId: number | null;
  } {
    return {
      nodes: this.nodes.map((n) => structuredCloneSafe(n)),
      events: [...this.eventLog],
      failures: [...this.failures],
      stats: { ...this.stats },
      processedSpans: [...this.processedSpans].map((k) => {
        const [s, e] = k.split('|').map(Number);
        return { start: s as number, end: e as number };
      }),
      rootId: this.symbolIntern.get(`${this.grammar.startSymbol}|0|${this.n}`) ?? null,
    };
  }

  // ---- 增量：从旧森林播种（先导入自足节点，再逐层导入依赖已就绪的备选） ----

  /**
   * 导入条件：符号的边界与内部字符身份必须仍匹配；备选的每个子节点都已作为
   * 同身份键的新节点存在（自底向上逐层就绪）。依赖未就绪的项绝不强行复用，
   * 最终未导入的项计入失效访问。文本长度相同不能作为复用理由。
   */
  private seedFromPrevious() {
    if (!this.previous || !this.prevIndex) return;
    this.reuse.consultedCache = true;
    const prev = this.previous;
    const idx = this.prevIndex;

    // 终结符：字符身份与标量一致才可复用（身份不变即内容不变；此处仍显式核对）
    for (const node of this.nodes) {
      if (node.kind !== 'terminal') continue;
      const old = idx.terminalsByIdentity.get(node.identity);
      if (old && old.value === node.value) {
        node.provenance = {
          origin: 'reused',
          key: node.key,
          fromRevision: old.provenance?.fromRevision ?? this.textRevision,
          // 边界按「当前文本」记录；字符身份未变即可复用，邻居变动不改变叶子身份
          boundary: { ...node.provenance.boundary },
          dependencies: [],
          validated: true,
        };
        if (!this.reusedKeySet.has(node.key)) {
          this.reusedKeySet.add(node.key);
          this.reuse.reusedTerminal += 1;
        }
      }
    }

    const pending: { symbol: ForestSymbolNode; packed: ForestPackedNode[] }[] = [];
    for (const node of prev.nodes) {
      if (node.kind !== 'symbol') continue;
      if (!idx.byKey.has(node.key)) continue;
      const packedNodes: ForestPackedNode[] = [];
      for (const pid of node.alternatives) {
        const pp = prev.nodes[pid] as ForestPackedNode;
        if (pp.children.every((cid) => {
          const c = prev.nodes[cid];
          return !!c && idx.byKey.has(c.key);
        })) {
          packedNodes.push(pp);
        }
      }
      pending.push({ symbol: node, packed: packedNodes });
    }

    let progress = true;
    let round = 0;
    while (progress && round < 64) {
      progress = false;
      round += 1;
      for (const entry of pending) {
        const sym = entry.symbol;
        const boundary = spanBoundary(this.tokens, sym.start, sym.end);
        const inner = this.tokens.slice(sym.start, sym.end).map((t) => t.identity);
        if (symbolKey(sym.symbol, boundary, inner) !== sym.key) continue;
        const ownerId = this.internSymbol(sym.symbol, sym.start, sym.end);
        const owner = this.nodes[ownerId] as ForestSymbolNode;
        let changed = false;
        for (const pp of entry.packed) {
          const childIds = pp.children.map((cid) => {
            const c = prev.nodes[cid] as ForestNode | undefined;
            return c ? this.newKeyToId.get(c.key) : undefined;
          });
          if (childIds.some((x) => x === undefined)) continue;
          const ids = childIds as number[];
          const packedId = this.internPacked(ownerId, this.productionOf(pp.productionId), pp.split, ids);
          const node = this.nodes[packedId] as ForestPackedNode;
          if (!owner.alternatives.includes(packedId)) {
            owner.alternatives.push(packedId);
          }
          if (node.provenance.origin !== 'reused') {
            node.provenance = {
              origin: 'reused',
              key: node.key,
              fromRevision: pp.provenance?.fromRevision ?? this.textRevision,
              boundary: { ...owner.provenance.boundary },
              dependencies: [...(pp.provenance?.dependencies ?? [])],
              validated: true,
            };
            if (!this.reusedKeySet.has(node.key)) {
              this.reusedKeySet.add(node.key);
              this.reuse.reusedPacked += 1;
            }
            this.emit({
              kind: 'reuse',
              start: owner.start,
              end: owner.end,
              productionId: pp.productionId,
              packedNodeId: packedId,
              message: `播种复用备选 #${pp.productionId}（依赖资格已核：${node.key}）`,
            });
            changed = true;
          }
        }
        if (changed && owner.provenance.origin !== 'reused' && owner.alternatives.length > 0) {
          owner.provenance = {
            origin: 'reused',
            key: owner.key,
            fromRevision: sym.provenance?.fromRevision ?? this.textRevision,
            boundary: { ...owner.provenance.boundary },
            dependencies: [],
            validated: true,
          };
          if (!this.reusedKeySet.has(owner.key)) {
            this.reusedKeySet.add(owner.key);
            this.reuse.reusedSymbol += 1;
          }
          progress = true;
        } else if (changed) {
          progress = true;
        }
      }
    }

    // 未导入的旧备选：依赖未满足或边界身份已改 —— 计失效访问，传播不套用
    for (const entry of pending) {
      const ownerId = this.newKeyToId.get(entry.symbol.key);
      const owner = ownerId !== undefined ? (this.nodes[ownerId] as ForestSymbolNode) : null;
      const importedKeys = new Set(
        owner ? owner.alternatives.map((pid) => (this.nodes[pid] as ForestPackedNode).key) : [],
      );
      let missing = 0;
      for (const pp of entry.packed) {
        const childKeys = pp.children.map((cid) => (prev.nodes[cid] as ForestNode | undefined)?.key ?? '');
        const key = packedKey(entry.symbol.key, pp.productionId, childKeys);
        if (!importedKeys.has(key)) missing += 1;
      }
      this.reuse.invalidatedVisits += missing;
    }
  }

  /** 本版已物化的节点键 -> 节点 id（供播种时解析子依赖） */
  private newKeyToId = new Map<string, number>();

  private productionOf(id: string): Production {
    const found = this.grammar.productions.find((p) => p.id === id);
    if (found) return found;
    // 兜底：规则身份未变时，导入备选总能找回对应规则；找回失败时保守新建
    return { id, lhs: '', rhs: [], sourceLine: 0, sourceText: '', explicitId: true };
  }

  private classifyReuse() {
    let edges = 0;
    for (const node of this.nodes) {
      if (node.kind === 'symbol') edges += node.alternatives.length;
      else if (node.kind === 'packed') edges += node.children.length;
    }
    this.reuse.residentDependencyEdges = edges;

    if (!this.incremental || !this.prevIndex) {
      // 全量重建：旧缓存从未被咨询，绝不把维护工作说成“已复用”
      this.reuse.consultedCache = false;
      this.reuse.invalidatedVisits = 0;
      this.reuse.reusedKeys = [];
      this.reuse.reusedSymbol = 0;
      this.reuse.reusedPacked = 0;
      this.reuse.reusedTerminal = 0;
    }
    for (const node of this.nodes) {
      const reused = node.provenance?.origin === 'reused';
      if (node.kind === 'symbol') {
        if (!reused) this.reuse.createdSymbol += 1;
      } else if (node.kind === 'packed') {
        if (!reused) this.reuse.createdPacked += 1;
      } else if (!reused) {
        this.reuse.createdTerminal += 1;
      }
    }
    // 复用细化：直接复用（依赖链已核并导入）与因依赖失效而重建（较上一版同键存在但未导入）分开计
    this.reuse.directReuse = this.reuse.reusedSymbol + this.reuse.reusedPacked + this.reuse.reusedTerminal;
    this.reuse.invalidatedPropagated = this.prevIndex
      ? [...this.prevIndex.byKey.keys()].filter((k) => !this.newKeyToId.has(k) && !this.reusedKeySet.has(k)).length
      : 0;
  }

  // ---- 单跨度闭包 ----

  private *closureSpan(s: number, e: number): Generator<StepEvent, 'ok' | 'budget' | 'unsettled'> {
    let round = 0;
    let changedGlobal = false;
    // 有限节点空间必然收敛；轮数上界随文法规模给出安全兜底
    const maxRounds = this.grammar.nonterminals.length * this.grammar.productions.length + 4;
    while (round < maxRounds) {
      round += 1;
      this.stats.closureRounds += 1;
      this.roundMemo.clear();
      let changedThisRound = false;
      this.emit({ kind: 'closure-round', start: s, end: e, round });

      for (const nt of this.grammar.nonterminals) {
        const prods = this.grammar.productionsByNT.get(nt) ?? [];
        for (const prod of prods) {
          this.stats.spanAttempts += 1;
          const predictKey = `${prod.id}|${s}|${e}`;
          if (!this.predictSeen.has(predictKey)) {
            this.predictSeen.add(predictKey);
            this.stats.predictEvents += 1;
            this.emit({ kind: 'predict', start: s, end: e, productionId: prod.id });
          }
          let matches: RHSMatch[];
          try {
            matches = this.matchRHS(prod, s, 0, e);
          } catch (err) {
            if (err instanceof BudgetError) {
              yield* this.drain();
              return 'budget';
            }
            throw err;
          }
          const covering = matches.filter((m) => m.end === e);
          if (covering.length === 0) {
            this.recordMatchFailure(prod, s, e);
            continue;
          }
          const ownerId = this.internSymbol(nt, s, e);
          for (const match of covering) {
            const split = match.children.slice(0, -1).map((cid) => this.nodeEnd(cid));
            const packedId = this.internPacked(ownerId, prod, split, match.children);
            const owner = this.nodes[ownerId] as ForestSymbolNode;
            if (!owner.alternatives.includes(packedId)) {
              owner.alternatives.push(packedId);
              changedThisRound = true;
              changedGlobal = true;
              this.stats.completeEvents += 1;
              this.emit({
                kind: 'complete',
                start: s,
                end: e,
                productionId: prod.id,
                symbolNodeId: ownerId,
                packedNodeId: packedId,
              });
            }
          }
        }
        yield* this.drain();
      }
      if (!changedThisRound) break;
    }
    if (round >= maxRounds && changedGlobal) {
      this.addFailure({
        productionId: '(closure)',
        start: s,
        end: e,
        rhsIndex: -1,
        message: `跨度 [${s},${e}) 闭包轮数达到安全上限仍在变化，按未完成处理以保证有限性`,
      });
      return 'unsettled';
    }
    return 'ok';
  }

  // ---- RHS 递归匹配（仅枚举 end <= targetEnd 的完整匹配）----

  private matchRHS(prod: Production, start: number, pos: number, targetEnd: number): RHSMatch[] {
    if (this.tickBudget()) throw new BudgetError();
    if (start > targetEnd) return [];
    if (pos === prod.rhs.length) return [{ end: start, children: [] }];

    const key = `${prod.id}|${start}|${pos}|${targetEnd}`;
    const cached = this.roundMemo.get(key);
    if (cached) return cached;

    const item = prod.rhs[pos] as Production['rhs'][number];
    const isLast = pos === prod.rhs.length - 1;
    const candidates: { nodeId: number; end: number }[] = [];
    if (item.kind === 't') {
      const tok = this.tokens[start];
      if (tok && tok.scalar === item.value && start + 1 <= targetEnd) {
        candidates.push({ nodeId: this.terminalByToken.get(start) as number, end: start + 1 });
      }
    } else {
      const map = this.byStart.get(start)?.get(item.name);
      if (map) {
        for (const nodeId of map) {
          const end = this.nodeEnd(nodeId);
          if (end > targetEnd) continue;
          // 末项必须恰好消费到 targetEnd，避免枚举所有中间终点再丢弃
          if (isLast && end !== targetEnd) continue;
          candidates.push({ nodeId, end });
        }
      }
    }

    if (candidates.length === 0) {
      this.roundMemo.set(key, []);
      return [];
    }

    const out: RHSMatch[] = [];
    for (const cand of candidates) {
      const tails = this.matchRHS(prod, cand.end, pos + 1, targetEnd);
      for (const tail of tails) {
        out.push({ end: tail.end, children: [cand.nodeId, ...tail.children] });
      }
    }
    this.roundMemo.set(key, out);
    return out;
  }

  private recordMatchFailure(prod: Production, s: number, e: number) {
    let pos = 0;
    let cursor = s;
    for (; pos < prod.rhs.length; pos++) {
      const item = prod.rhs[pos] as Production['rhs'][number];
      if (item.kind === 't') {
        const tok = this.tokens[cursor];
        if (!tok || tok.scalar !== item.value) break;
        cursor += 1;
      } else {
        const map = this.byStart.get(cursor)?.get(item.name);
        const ok = map?.some((id) => this.nodeEnd(id) <= e);
        if (!ok) break;
        const anyEnd = map?.find((id) => this.nodeEnd(id) > cursor);
        cursor = anyEnd !== undefined ? this.nodeEnd(anyEnd) : cursor;
      }
    }
    this.addFailure({
      productionId: prod.id,
      start: s,
      end: e,
      rhsIndex: pos,
      message:
        pos >= prod.rhs.length
          ? `规则 ${prod.id} 在 [${s},${e}) 的分裂枚举未得到整跨覆盖`
          : `规则 ${prod.id} 在 [${s},${e}) 推进到右侧第 ${pos + 1} 项时无可继续的跨度`,
    });
  }

  // ---- 节点驻留（interning）----

  private internSymbol(symbol: string, start: number, end: number): number {
    const spanKey = `${symbol}|${start}|${end}`;
    const existing = this.symbolIntern.get(spanKey);
    if (existing !== undefined) return existing;
    const id = this.nodes.length;
    const boundary = spanBoundary(this.tokens, start, end);
    const inner = this.tokens.slice(start, end).map((t) => t.identity);
    const key = symbolKey(symbol, boundary, inner);
    const node: ForestSymbolNode = {
      kind: 'symbol',
      id,
      symbol,
      start,
      end,
      alternatives: [],
      key,
      provenance: {
        origin: 'created',
        key,
        fromRevision: this.textRevision,
        boundary,
        dependencies: [],
        validated: true,
      },
    };
    this.nodes.push(node);
    if (!this.newKeyToId.has(key)) {
      this.newKeyToId.set(key, id);
      this.setKeyStore.add(id);
    }
    this.symbolIntern.set(spanKey, id);
    this.stats.symbolNodes += 1;
    let m = this.byStart.get(start);
    if (!m) {
      m = new Map();
      this.byStart.set(start, m);
    }
    const list = m.get(symbol);
    if (list) list.push(id);
    else m.set(symbol, [id]);
    return id;
  }

  private internTerminal(tok: InputToken): number {
    const existing = this.terminalByToken.get(tok.index);
    if (existing !== undefined) return existing;
    const id = this.nodes.length;
    const boundary = spanBoundary(this.tokens, tok.index, tok.index + 1);
    const key = terminalKey(tok.identity);
    const node: ForestTerminalNode = {
      kind: 'terminal',
      id,
      value: tok.scalar,
      tokenIndex: tok.index,
      start: tok.index,
      end: tok.index + 1,
      identity: tok.identity,
      key,
      provenance: {
        origin: 'created',
        key,
        fromRevision: this.textRevision,
        boundary,
        dependencies: [],
        validated: true,
      },
    };
    this.nodes.push(node);
    if (!this.newKeyToId.has(key)) {
      this.newKeyToId.set(key, id);
      this.setKeyStore.add(id);
    }
    this.terminalByToken.set(tok.index, id);
    this.stats.terminalNodes += 1;
    return id;
  }

  private internPacked(
    ownerId: number,
    prod: Production,
    split: number[],
    children: number[],
  ): number {
    const spanKey = `${ownerId}|${prod.id}|${split.join(',')}`;
    const existing = this.packedIntern.get(spanKey);
    if (existing !== undefined) return existing;
    const id = this.nodes.length;
    const cyclic = children.includes(ownerId);
    const owner = this.nodes[ownerId] as ForestSymbolNode;
    const childKeys = children.map((cid) => this.nodes[cid]?.key ?? `?${cid}`);
    const key = packedKey(owner.key, prod.id, childKeys);
    const node: ForestPackedNode = {
      kind: 'packed',
      id,
      ownerSymbolId: ownerId,
      productionId: prod.id,
      split,
      children,
      cyclic,
      zeroSpan: owner.start === owner.end,
      key,
      provenance: {
        origin: 'created',
        key,
        fromRevision: this.textRevision,
        boundary: { ...owner.provenance.boundary },
        dependencies: childKeys,
        validated: true,
      },
    };
    this.nodes.push(node);
    this.packedIntern.set(spanKey, id);
    this.stats.packedNodes += 1;
    return id;
  }

  private nodeEnd(id: number): number {
    const n = this.nodes[id];
    if (!n) return 0;
    if (n.kind === 'packed') return (this.nodes[n.ownerSymbolId] as ForestSymbolNode).end;
    return n.end;
  }

  // ---- 环定位 ----

  private findCycles(rootId: number | null): CycleInfo[] {
    const cycles: CycleInfo[] = [];
    const seenKeys = new Set<string>();
    const stack: number[] = [];
    const onStack = new Set<number>();

    const dfs = (symbolId: number) => {
      if (onStack.has(symbolId)) {
        const idx = stack.indexOf(symbolId);
        const symPath = [...stack.slice(idx), symbolId];
        const packedPath: number[] = [];
        for (let k = idx; k < stack.length; k++) {
          const sid = stack[k] as number;
          const snode = this.nodes[sid] as ForestSymbolNode;
          const nextSym = stack[k + 1] ?? symbolId;
          const packed = snode.alternatives.find((pid) => {
            const p = this.nodes[pid] as ForestPackedNode;
            return p.children.includes(nextSym);
          });
          if (packed !== undefined) packedPath.push(packed);
        }
        const key = symPath.join('>');
        if (!seenKeys.has(key) && cycles.length < 50) {
          seenKeys.add(key);
          const names = symPath.map((sid) => {
            const sn = this.nodes[sid] as ForestSymbolNode;
            return `${sn.symbol}[${sn.start},${sn.end})`;
          });
          cycles.push({
            symbolPath: symPath,
            packedPath,
            description: `空推导环：${names.join(' → ')}（经 ${packedPath
              .map((pid) => (this.nodes[pid] as ForestPackedNode).productionId)
              .join('、')} 回到起点，森林保留环边但不展开）`,
          });
        }
        return;
      }
      const node = this.nodes[symbolId];
      if (!node || node.kind !== 'symbol') return;
      onStack.add(symbolId);
      stack.push(symbolId);
      for (const pid of node.alternatives) {
        const p = this.nodes[pid] as ForestPackedNode;
        for (const cid of p.children) {
          const child = this.nodes[cid];
          if (child && child.kind === 'symbol') dfs(cid);
        }
      }
      stack.pop();
      onStack.delete(symbolId);
    };

    if (rootId !== null) {
      dfs(rootId);
    } else {
      for (const node of this.nodes) {
        if (node.kind === 'symbol') dfs(node.id);
      }
    }
    return cycles;
  }

  // ---- 有限树计数（环边不计入有限树）----

  private countTrees(rootId: number | null): { finite: bigint; capped: boolean } {
    if (rootId === null) return { finite: 0n, capped: false };
    const memo = new Map<number, bigint>();
    const onStack = new Set<number>();
    let capped = false;

    const dfs = (id: number): bigint => {
      const node = this.nodes[id];
      if (!node) return 0n;
      if (node.kind === 'terminal') return 1n;
      if (node.kind === 'packed') {
        let prod = 1n;
        for (const cid of node.children) {
          const child = this.nodes[cid];
          if (child && child.kind === 'symbol' && onStack.has(cid)) {
            prod = 0n;
            break;
          }
          prod *= dfs(cid);
          if (prod > TREE_COUNT_CAP) {
            capped = true;
            prod = TREE_COUNT_CAP;
          }
        }
        return prod;
      }
      if (onStack.has(id)) return 0n;
      const m = memo.get(id);
      if (m !== undefined) return m;
      onStack.add(id);
      let sum = 0n;
      for (const pid of node.alternatives) {
        sum += dfs(pid);
        if (sum > TREE_COUNT_CAP) {
          capped = true;
          sum = TREE_COUNT_CAP;
          break;
        }
      }
      onStack.delete(id);
      memo.set(id, sum);
      return sum;
    };

    return { finite: dfs(rootId), capped };
  }

  private buildCoverage(): CoverageCell[] {
    const cells: CoverageCell[] = [];
    for (const key of this.processedSpans) {
      const [s, e] = key.split('|').map(Number);
      const symbols: string[] = [];
      for (const nt of this.grammar.nonterminals) {
        if (this.symbolIntern.has(`${nt}|${s}|${e}`)) symbols.push(nt);
      }
      if (symbols.length) cells.push({ start: s as number, end: e as number, symbols });
    }
    cells.sort((a, b) => a.start - b.start || a.end - b.end);
    return cells;
  }

  private *drain(): Generator<StepEvent> {
    while (this.pending.length > 0) {
      const ev = this.pending.shift() as StepEvent;
      yield ev;
    }
  }

  private addFailure(f: ParseFailure) {
    const key = `${f.productionId}|${f.start}|${f.end}|${f.rhsIndex}`;
    if (this.failureKeys.has(key)) return;
    if (this.failures.length >= this.opts.maxFailures) {
      this.stats.failuresTruncated = true;
      return;
    }
    this.failureKeys.add(key);
    this.failures.push(f);
    this.emit({
      kind: 'failure',
      start: f.start,
      end: f.end,
      productionId: f.productionId,
      failure: f,
    });
  }

  private tickBudget(): boolean {
    this.stats.budgetUsed += 1;
    if (this.opts.budgetLimit > 0 && this.stats.budgetUsed > this.opts.budgetLimit) {
      return true;
    }
    return this.cancel.cancelled;
  }

  private emit(ev: Omit<StepEvent, 'seq'>) {
    if (this.eventLog.length >= this.opts.maxEvents) return;
    const full: StepEvent = { ...ev, seq: this.seq++ };
    this.eventLog.push(full);
    this.pending.push(full);
  }
}

class BudgetError extends Error {}

function structuredCloneSafe<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
