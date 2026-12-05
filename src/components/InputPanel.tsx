import type { Workbench } from '../state/useWorkbench';

export function InputPanel({ wb }: { wb: Workbench }) {
  const { input, tokenize, highlight, tokens, selection } = wb;

  const hit = (index: number) =>
    highlight.ranges.some(([s, e]) => index >= s && index < e);

  return (
    <div className="panel">
      <h2>
        待解析文本
        <span className="tag">
          文本修订 v{wb.inputVersion} · {input.length} UTF-16 码元 · {tokens.length} 标量
        </span>
      </h2>
      <textarea
        rows={4}
        spellCheck={false}
        value={input}
        onChange={(e) => wb.setInput(e.target.value)}
        onCompositionStart={wb.beginCompose}
        onCompositionEnd={(e) => wb.endCompose((e.target as HTMLTextAreaElement).value)}
        data-testid="input-editor"
      />
      {wb.composing && (
        <div className="small muted" style={{ marginTop: 4 }}>
          输入法合成中：合成结束才提交一次解析改动（期间不重解析）。
        </div>
      )}

      {!tokenize.ok ? (
        <>
          <div className="diag error">分词被拒绝：{tokenize.error.message}</div>
          <div className="small muted" style={{ marginTop: 6 }}>
            高亮绝不会跳过拒绝原因或拆开表情：出错位置前的标量仍按码点边界显示，错误代理项单独标红。
          </div>
          <div className="scalar-row">
            {tokens.map((t) => (
              <span key={t.index} className="scalar-chip">
                <span className="idx">#{t.index}</span>
                {t.scalar}
              </span>
            ))}
            <span className="scalar-chip err" title={`UTF-16 偏移 ${tokenize.error.utf16Offset}`}>
              孤立代理项 @{tokenize.error.utf16Offset}
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="small muted" style={{ marginTop: 6 }}>
            共 {tokens.length} 个 Unicode 标量；芯片后缀 <code>@身份</code> 为跨编辑稳定字符身份，
            <code>[utf16)</code> 为该版半开偏移。表情整体成词、不被拆字。
          </div>
          <div className="scalar-row">
            {tokens.length === 0 && <span className="muted small">空输入（零标量，用于空串文法）</span>}
            {tokens.map((t) => (
              <span key={t.identity} className={`scalar-chip ${hit(t.index) ? 'hit' : ''}`}>
                <span className="idx">#{t.index}</span>
                {t.scalar}
                <span className="idx" title="跨编辑稳定字符身份">
                  @{t.identity}
                </span>
                <span className="idx">
                  [{t.utf16Start},{t.utf16End})
                </span>
              </span>
            ))}
          </div>
          {highlight.productionId && (
            <div className="small" style={{ marginTop: 6, color: 'var(--accent-2)' }}>
              规则 {highlight.productionId} 当前消费的标量范围：
              {highlight.ranges.length === 0
                ? ' 零长度（空串/空推导）'
                : highlight.ranges.map(([s, e]) => ` [${s},${e})`).join('，')}
            </div>
          )}
        </>
      )}

      {selection.invalidated && (
        <div className="diag error" style={{ marginTop: 8 }} data-testid="selection-invalid">
          选区已失效：{selection.invalidReason}
        </div>
      )}

      <div className="divider" />
      <div className="hrow" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <button disabled={!wb.canUndo} onClick={wb.undoText} data-testid="undo-text">
          撤销（恢复身份）
        </button>
        <button disabled={!wb.canRedo} onClick={wb.redoText} data-testid="redo-text">
          重做
        </button>
        <span className="small muted">持续编辑解析：</span>
        <button
          className={wb.continuous ? 'primary' : ''}
          onClick={() => wb.setContinuous(!wb.continuous)}
          data-testid="toggle-continuous"
        >
          {wb.continuous ? '已开启（提交即重解析）' : '关闭（手动运行）'}
        </button>
        <span className="small muted">预算（0=不限）：</span>
        <input
          type="number"
          min={0}
          value={wb.budgetLimit}
          style={{ width: 90 }}
          onChange={(e) => wb.setBudgetLimit(Math.max(0, Number(e.target.value) || 0))}
        />
      </div>

      {wb.editLog.length > 0 && (
        <>
          <div className="small muted" style={{ marginTop: 8 }}>
            文本编辑历史（当前稿修订 v{wb.inputVersion}）— 保存 JSON 只含当前稿与文法，重开全量重建
          </div>
          <div className="scroll-box" style={{ marginTop: 4, maxHeight: 120 }}>
            {wb.editLog
              .slice()
              .reverse()
              .map((h, i) => (
                <div key={`${h.revision}-${i}`} className="ev">
                  <span className="k">v{h.revision}</span>
                  <span>
                    {' '}
                    {h.at} · {h.summary}
                  </span>
                </div>
              ))}
          </div>
        </>
      )}
    </div>
  );
}
