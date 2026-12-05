// 增量解析支撑：稳定节点身份键、旧森林证据索引、森林边集合比较与差异
//
// 复用资格（严格）：
//  - 规则稿指纹未变（否则整座旧图表待建，不咨询缓存）；
//  - 终结符：字符 identity 在新文本中仍存在且标量相同；
//  - 符号节点：跨度左右边界 identity 未改（键相同），且至少一个备选通过依赖校验；
//  - packed 备选：属主边界 + 规则编号未改，且每个子节点在新森林中以同身份键存活。
// 跨越删除/插入边界、或零长闭包位置变化的节点，其键因边界 identity 改变而失配 → 传播失效。
// 绝不以“新旧长度相同”为由沿旧跨度套用旧树。

import type {
  DerivationResult,
  ForestNode,
  ForestPackedNode,
  ForestSymbolNode,
  ForestTerminalNode,
  InputToken,
} from './types';

export const BOS = -1;
export const EOS = -2;

/** 跨度边界身份：起点左侧字符 identity 与终点右侧字符 identity */
export function spanBoundary(tokens: InputToken[], start: number, end: number): { left: number; right: number } {
  return {
    left: start <= 0 ? BOS : (tokens[start - 1]?.identity ?? EOS),
    right: end >= tokens.length ? EOS : (tokens[end]?.identity ?? EOS),
  };
}

/** 64 位混合哈希（FNV-1a 风格），把任意长度身份序列压成定长键片段 */
export function mixHash(parts: (string | number)[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const part of parts) {
    const str = String(part);
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (ch + i + 1), 2246822507) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ 0xc2b2ae35, 0x27d4eb2f) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * 符号身份键：符号 + 跨度边界 identity + 跨度内字符 identity序列的定长哈希。
 * 内部身份进入键，避免“外边界相同但内部被编辑”的跨度被误当作可复用；
 * 绝不因新旧长度相同就沿旧跨度套树。
 */
export function symbolKey(
  symbol: string,
  boundary: { left: number; right: number },
  innerIdentities: number[],
): string {
  return `S:${symbol}|${boundary.left}|${boundary.right}|${mixHash(innerIdentities)}`;
}

export function terminalKey(identity: number): string {
  return `T:${identity}`;
}

export function packedKey(ownerKey: string, productionId: string, childKeys: string[]): string {
  return `P:${ownerKey}|${productionId}|${mixHash(childKeys)}`;
}

export interface PreviousForestIndex {
  /** 全部旧节点按身份键索引（同一键只保留首个） */
  byKey: Map<string, ForestNode>;
  /** 旧终结符按 identity 索引 */
  terminalsByIdentity: Map<number, ForestTerminalNode>;
}

export function indexPreviousForest(previous: DerivationResult): PreviousForestIndex {
  const byKey = new Map<string, ForestNode>();
  const terminalsByIdentity = new Map<number, ForestTerminalNode>();
  for (const node of previous.nodes) {
    if (!node.key) continue;
    if (!byKey.has(node.key)) byKey.set(node.key, node);
    if (node.kind === 'terminal') terminalsByIdentity.set(node.identity, node);
  }
  return { byKey, terminalsByIdentity };
}

// ---- 规范化森林边集合（按内容而非节点 id；供逐版比较与差异展示） ----

export interface NormalizedEdge {
  kind: 'symbol-alt' | 'alt-child' | 'terminal-leaf';
  /** 规范描述：符号/规则/分裂边界/字符身份，而非节点 id */
  label: string;
  /** 该边所属跨度的边界身份 */
  boundary: [number, number];
}

export function normalizedForestEdges(result: DerivationResult): NormalizedEdge[] {
  const edges: NormalizedEdge[] = [];
  const seen = new Set<string>();
  const push = (e: NormalizedEdge) => {
    const k = `${e.kind}|${e.label}|${e.boundary[0]}|${e.boundary[1]}`;
    if (!seen.has(k)) {
      seen.add(k);
      edges.push(e);
    }
  };
  for (const node of result.nodes) {
    if (node.kind === 'symbol') {
      for (const pid of node.alternatives) {
        const p = result.nodes[pid] as ForestPackedNode;
        const childKeys = p.children.map((cid) => {
          const c = result.nodes[cid] as ForestNode;
          return c?.key ?? `?${cid}`;
        });
        push({
          kind: 'symbol-alt',
          label: `${node.symbol}[${node.start},${node.end})→#${p.productionId}(${p.split.join(',')})`,
          boundary: [node.provenance.boundary.left, node.provenance.boundary.right],
        });
        push({
          kind: 'alt-child',
          label: `#${p.productionId}⇒${childKeys.join('&')}`,
          boundary: [node.provenance.boundary.left, node.provenance.boundary.right],
        });
      }
    } else if (node.kind === 'terminal') {
      push({
        kind: 'terminal-leaf',
        label: `${JSON.stringify(node.value)}@T${node.identity}`,
        boundary: [node.provenance.boundary.left, node.provenance.boundary.right],
      });
    }
  }
  const keyOf = (e: NormalizedEdge) => `${e.kind}|${e.label}|${e.boundary[0]}|${e.boundary[1]}`;
  return edges.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

export interface ForestDiff {
  added: NormalizedEdge[];
  removed: NormalizedEdge[];
  common: number;
}

export function diffForestEdges(older: DerivationResult | null, newer: DerivationResult): ForestDiff {
  if (!older) return { added: normalizedForestEdges(newer), removed: [], common: 0 };
  const a = normalizedForestEdges(older);
  const b = normalizedForestEdges(newer);
  const keyOf = (e: NormalizedEdge) => `${e.kind}|${e.label}|${e.boundary[0]}|${e.boundary[1]}`;
  const aset = new Set(a.map(keyOf));
  const bset = new Set(b.map(keyOf));
  return {
    added: b.filter((e) => !aset.has(keyOf(e))),
    removed: a.filter((e) => !bset.has(keyOf(e))),
    common: a.filter((e) => bset.has(keyOf(e))).length,
  };
}

/** 供界面使用的节点标签 */
export function nodeInspectLabel(node: ForestNode): string {
  if (node.kind === 'symbol') return `${node.symbol}[${node.start},${node.end})`;
  if (node.kind === 'terminal') return `“${node.value}” #${node.tokenIndex} (id ${node.identity})`;
  return `#${node.productionId}`;
}

export function proofSummary(node: ForestNode): string {
  const p = node.provenance;
  if (!p) return '无身份信息（旧版结果）';
  const parts = [
    p.origin === 'reused' ? `复用自修订 v${p.fromRevision}` : `修订 v${p.fromRevision} 新建`,
    p.validated ? '依赖资格已核' : '依赖资格未核',
  ];
  return parts.join(' · ');
}

export function boundaryOwnerText(node: ForestSymbolNode, tokens: InputToken[]): string {
  const { left, right } = node.provenance.boundary;
  const desc = (id: number) =>
    id === BOS ? 'BOS' : id === EOS ? 'EOS' : `字符#${id}${tokens.find((t) => t.identity === id)?.scalar ?? '(已删)'}`;
  return `${desc(left)} … ${desc(right)}`;
}
