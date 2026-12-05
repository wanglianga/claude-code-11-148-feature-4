import type { InputToken, TokenizeResult } from './types';

export type { InputToken, TokenizeResult } from './types';

/**
 * 按 Unicode 标量（code point，排除代理项码点 U+D800–U+DFFF）分词。
 * 保留每个标量在原 JS 字符串（UTF-16）中的半开偏移，
 * 使上层高亮可以严格按码点边界着色，绝不拆开表情等增补平面字符。
 * 孤立高/低代理项直接报错并给出 UTF-16 偏移。
 *
 * identity 参数：可传入一组既有稳定身份（按标量序号一一对应）。
 * 用于“未改文本的重新分词”场景；省略时按旧规则从 0 起编号。
 */
/**
 * 宽松标量扫描（仅用于编辑器状态与稳定身份的维持）：孤立代理由单个 UTF-16 码元成“词”，
 * 使非法文本也能进入编辑状态，由 tokenizeScalars 报错并禁止解析。
 */
export function lenientScalarSplit(input: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out.push(input.slice(i, i + 2));
        i += 2;
        continue;
      }
    }
    out.push(input[i] as string);
    i += 1;
  }
  return out;
}

export function tokenizeScalars(input: string, identities?: number[]): TokenizeResult {
  const tokens: InputToken[] = [];
  let i = 0;
  let index = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : NaN;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const codePoint = (code - 0xd800) * 0x400 + next - 0xdc00 + 0x10000;
        tokens.push({
          index,
          scalar: input.slice(i, i + 2),
          codePoint,
          utf16Start: i,
          utf16End: i + 2,
          identity: identities?.[index] ?? index,
        });
        i += 2;
        index += 1;
      } else {
        return {
          ok: false,
          error: {
            message: `UTF-16 偏移 ${i} 处出现孤立高代理项 U+${code
              .toString(16)
              .toUpperCase()
              .padStart(4, '0')}，不是合法 Unicode 标量，无法分词`,
            utf16Offset: i,
          },
        };
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return {
        ok: false,
        error: {
          message: `UTF-16 偏移 ${i} 处出现孤立低代理项 U+${code
            .toString(16)
            .toUpperCase()
            .padStart(4, '0')}，不是合法 Unicode 标量，无法分词`,
          utf16Offset: i,
        },
      };
    } else {
      tokens.push({
        index,
        scalar: input[i] as string,
        codePoint: code,
        utf16Start: i,
        utf16End: i + 1,
        identity: identities?.[index] ?? index,
      });
      i += 1;
      index += 1;
    }
  }
  return { ok: true, tokens };
}

/** 判断字符串是否由合法标量组成（用于终结符字面量校验） */
export function assertScalarSequence(literal: string): string | null {
  const r = tokenizeScalars(literal);
  if (!r.ok) return r.error.message;
  return null;
}

/** 文本编辑：以旧文本的标量半开范围 + 插入串表示 */
export interface TextEdit {
  /** 旧文本中的标量半开范围 [from, to)；before === after 时为纯插入点 */
  from: number;
  to: number;
  /** 插入的字符串（可为空串 = 纯删除；表情等多标量同样展开） */
  insert: string;
}

export interface TextIdentityState {
  text: string;
  /** 按标量序号稳定身份；与 tokenizeScalars(text) 的 token 序号一一对应 */
  identities: number[];
  /** 下一个可用身份（只增不减） */
  nextIdentity: number;
  /** 文本修订（独立于文法/运行/选区修订） */
  revision: number;
}

/**
 * 应用一次文本编辑：未改前段与未改后段保留原稳定身份；
 * 插入串（若为非空）分配新身份。旧文本长度被用来核对编辑范围。
 */
export function applyTextEdit(state: TextIdentityState, edit: TextEdit): {
  ok: true;
  state: TextIdentityState;
  /** 被删除的旧身份（用于把指向它们的选区/引用转失效） */
  removedIdentities: number[];
} | { ok: false; error: string } {
  // 编辑范围按宽松标量索引核对（与编辑器所见一致；非法文本也维持身份）
  const prevParts = lenientScalarSplit(state.text);
  const n = prevParts.length;
  if (!(Number.isInteger(edit.from) && edit.from >= 0 && edit.from <= edit.to && edit.to <= n)) {
    return { ok: false, error: `编辑范围 [${edit.from},${edit.to}) 超出旧文本标量数 ${n}` };
  }
  const insParts = lenientScalarSplit(edit.insert);

  const prevIds = state.identities.slice();
  // 旧身份数组可能对应严格标量数；非法文本以宽松切分长度为准，缺失身份补号
  const baseIds = prevIds.length === n ? prevIds : prevIds.slice(0, n);
  const headIds = baseIds.slice(0, edit.from);
  const tailIds = baseIds.slice(edit.to);
  const removedIdentities = baseIds.slice(edit.from, edit.to);

  const newIds: number[] = [];
  let next = state.nextIdentity;
  for (let k = 0; k < insParts.length; k++) newIds.push(next++);

  const identities = [...headIds, ...newIds, ...tailIds];
  const keptBefore = prevParts.slice(0, edit.from).join('');
  const keptAfter = prevParts.slice(edit.to).join('');
  const text = keptBefore + edit.insert + keptAfter;

  return {
    ok: true,
    state: {
      text,
      identities,
      nextIdentity: next,
      revision: state.revision + 1,
    },
    removedIdentities,
  };
}

/** 便捷：由文本构建带稳定身份的状态（初始身份 = 标量序号） */
export function initialIdentityState(text: string): TextIdentityState {
  const tz = tokenizeScalars(text);
  if (!tz.ok) throw new Error(tz.error.message);
  return {
    text,
    identities: tz.tokens.map((t) => t.index),
    nextIdentity: tz.tokens.length,
    revision: 1,
  };
}

/**
 * 把「旧文本 → 新文本」的改动表示为一次编辑：在标量层面找公共前/后缀，
 * 中间段替换为插入串（可能为空）。表情按标量整体处理，不拆代理对。
 */
export function computeTextEdit(oldText: string, newText: string): TextEdit {
  // 宽松切分：非法代理项按单码元参与编辑，才能让判错文本进入状态并显示拒绝原因
  const oldT = lenientScalarSplit(oldText);
  const newT = lenientScalarSplit(newText);
  const max = Math.min(oldT.length, newT.length);
  let p = 0;
  while (p < max && oldT[p] === newT[p]) p += 1;
  let s = 0;
  while (s < max - p && oldT[oldT.length - 1 - s] === newT[newT.length - 1 - s]) s += 1;
  return {
    from: p,
    to: oldT.length - s,
    insert: newT.slice(p, newT.length - s).join(''),
  };
}

/** 由当前带身份的状态直接应用「新整串」：内部转成一次编辑并保留未改字符身份 */
export function retargetIdentityState(
  state: TextIdentityState,
  nextText: string,
): ReturnType<typeof applyTextEdit> {
  return applyTextEdit(state, computeTextEdit(state.text, nextText));
}
