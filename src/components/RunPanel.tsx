import type { Workbench } from '../state/useWorkbench';
import type { DerivationResult } from '../core/types';
import { diffForestEdges, proofSummary } from '../core/incremental';

function reusedProof(result: DerivationResult): string {
  const reused = result.nodes.filter((n) => n.provenance?.origin === 'reused').length;
  if (reused === 0) return '';
  const sample = result.nodes.find((n) => n.provenance?.origin === 'reused');
  return `示例复用节点：${sample ? proofSummary(sample) : ''}（点击森林节点可展开边界身份与依赖资格）`;
}

export function RunPanel({ wb }: { wb: Workbench }) {
  const { run, compiled, tokenize, stale, textStale, draftStale } = wb;
  const running = run.status === 'running';
  const stepping = running && wb.stepping;
  const result = run.result;
  const events = run.liveSnapshot?.events ?? run.events;
  const failures = run.liveSnapshot?.failures ?? result?.failures ?? [];
  const stats = run.liveSnapshot?.stats ?? result?.stats;
  const reuse = run.reuse ?? result?.reuse ?? null;

  const cannotStart = !compiled.eligible || !tokenize.ok;

  // 当前森林 vs 上一版成功森林的新旧差异（按规范化边集合，而非节点 id）
  const previous = wb.lastSuccessfulResult.current;
  const diff = result && previous && result !== previous ? diffForestEdges(previous, result) : null;

  return (
    <div className="panel">
      <h2>
        解析运行
        <span className="tag">
          运行 #{run.runId} · 绑定规则 v{run.runDraftVersion}/文本 v{run.runTextRevision} ·
          {run.mode === 'incremental' ? '增量（复用旧图表）' : '全量重建'}
        </span>
      </h2>

      <div className="hrow">
        <button className="primary" disabled={cannotStart || running} onClick={wb.runFull}>
          {wb.continuous ? '立即解析' : '完整运行'}
        </button>
        <button disabled={cannotStart || running} onClick={wb.startStepping}>
          进入单步
        </button>
        <button disabled={!stepping} onClick={wb.stepOnce}>
          单步下一步
        </button>
        <button disabled={!stepping} onClick={wb.drainToEnd}>
          跑到结束
        </button>
        <button className="danger" disabled={!running} onClick={wb.cancelRun}>
          取消
        </button>
        <button disabled={run.status === 'idle'} onClick={wb.discardRun}>
          清除森林
        </button>
      </div>

      {cannotStart && (
        <div className="diag error" style={{ marginTop: 8 }}>
          {!compiled.eligible
            ? '文法未通过编译，请先消除错误诊断'
            : '输入含孤立代理项，无法分词，请先修正输入'}
        </div>
      )}

      {stale && (
        <div className="banner stale" style={{ marginTop: 8 }} data-testid="stale-banner">
          当前森林已过期：{draftStale ? '文法规则在本次运行之后被修改' : ''}
          {draftStale && textStale ? '，且' : ''}
          {textStale ? '输入文本在本次运行之后被修改' : ''}（当前规则 v{wb.draftVersion}/文本 v
          {wb.inputVersion}；森林绑定 v{run.runDraftVersion}/v{run.runTextRevision}）。旧任务绑定其启动时的快照，不会回填到新文本；请重新解析。
        </div>
      )}

      {run.status === 'running' && run.liveSnapshot && (
        <div className="small muted" style={{ marginTop: 8 }}>
          单步进行中：{run.liveSnapshot.nodes.length} 个节点已驻留；复用/失效结论在完整跑完后给出。
        </div>
      )}

      {result?.status === 'incomplete' && (
        <div className="banner incomplete" style={{ marginTop: 8 }}>
          未完成（当前修订 v{run.runTextRevision}）：预算 {result.stats.budgetLimit} 用尽（实际{' '}
          {result.stats.budgetUsed} 步）。这只说明还有候选没算到，不能据此宣称输入被拒绝；已驻留的部分森林照常展示。
          {run.priorRunId !== null && (
            <>
              {' '}
              上一版结果仍是运行 #{run.priorRunId} 的旧版森林，未与当前修订混合边。
            </>
          )}
        </div>
      )}
      {result?.status === 'cancelled' && (
        <div className="banner cancelled" style={{ marginTop: 8 }}>
          已取消：保留取消前已生成的部分森林与驻留状态。
        </div>
      )}
      {result?.status === 'complete' && result.accepted && (
        <div className="banner ok" style={{ marginTop: 8 }}>
          整串接受：起始符 {compiled.grammar?.startSymbol} 覆盖整个输入 [0,{result.tokenCount})，
          有限树 {result.finiteTreeCount.toString()}
          {result.finiteTreeCountCapped ? '（达计数上限）' : ''} 棵
          {result.infiniteDerivations ? '；另检测到空推导环，存在无限多推导' : ''}。
        </div>
      )}
      {result?.status === 'complete' && !result.accepted && (
        <div className="banner cancelled" style={{ marginTop: 8 }}>
          拒绝：起始符无法覆盖整个输入；下列失败跨度组合说明卡点，而不是用“第一棵成功树”冒充结论。
        </div>
      )}

      {stats && (
        <div className="stat-grid" style={{ marginTop: 10 }}>
          <span>驻留符号节点 <b>{stats.symbolNodes}</b></span>
          <span>备选（packed）节点 <b>{stats.packedNodes}</b></span>
          <span>终结符节点 <b>{stats.terminalNodes}</b></span>
          <span>闭包轮次 <b>{stats.closureRounds}</b></span>
          <span>预测驻留 <b>{stats.predictEvents}</b></span>
          <span>跨度尝试 <b>{stats.spanAttempts}</b></span>
          <span>预算用量 <b>{stats.budgetUsed}</b></span>
        </div>
      )}

      {reuse && (
        <div style={{ marginTop: 10 }} data-testid="reuse-stats">
          <div className="small muted">
            增量解析统计（
            {reuse.mode === 'incremental' ? '增量模式' : '全量重建'}
            {reuse.grammarChanged ? ' · 规则已改：整座旧图表待建' : ''}
            {reuse.consultedCache ? ' · 已咨询旧缓存' : ' · 未咨询旧缓存'}
            ）：
          </div>
          <div className="stat-grid" style={{ marginTop: 6 }}>
            <span>
              新建 符号/备选/终结{' '}
              <b>
                {reuse.createdSymbol}/{reuse.createdPacked}/{reuse.createdTerminal}
              </b>
            </span>
            <span>
              实际复用 符号/备选/终结{' '}
              <b>
                {reuse.reusedSymbol}/{reuse.reusedPacked}/{reuse.reusedTerminal}
              </b>
            </span>
            <span>失效访问 <b>{reuse.invalidatedVisits}</b></span>
            <span>常驻依赖边 <b>{reuse.residentDependencyEdges}</b></span>
          </div>
          {reuse.mode === 'full' && (
            <div className="small muted" style={{ marginTop: 4 }}>
              全量重建：未咨询旧缓存，因此复用计数为 0（不把维护工作隐藏，也不虚报为已复用）。
            </div>
          )}
        </div>
      )}

      {diff && (
        <div style={{ marginTop: 10 }} data-testid="forest-diff">
          <div className="small muted">
            新旧森林差异（规范化边集合，非节点 id）：共同 {diff.common} 条边 · 新增 {diff.added.length} ·
            删除 {diff.removed.length}
          </div>
          <div className="scroll-box" style={{ marginTop: 4, maxHeight: 110 }}>
            {diff.removed.slice(0, 30).map((e, i) => (
              <div key={`r${i}`} className="ev failure">
                <span className="k">−</span>
                <span>
                  {' '}
                  {e.kind} {e.label}
                </span>
              </div>
            ))}
            {diff.added.slice(0, 30).map((e, i) => (
              <div key={`a${i}`} className="ev complete">
                <span className="k">+</span>
                <span>
                  {' '}
                  {e.kind} {e.label}
                </span>
              </div>
            ))}
            {(diff.added.length > 30 || diff.removed.length > 30) && (
              <div className="small muted" style={{ padding: 4 }}>
                （展示前 30 条，各侧共 {diff.added.length + diff.removed.length} 条变化）
              </div>
            )}
          </div>
        </div>
      )}

      {result && result.cycles.length > 0 && (
        <div style={{ marginTop: 10 }}>
          {result.cycles.map((c, i) => (
            <div key={i} className="cycle-note" style={{ marginBottom: 4 }}>
              ⟳ {c.description}
            </div>
          ))}
          <div className="small muted">
            环在森林中以红色虚线保留并可定位；经过环边的分支不计入有限树，也不会被递归展开。
          </div>
        </div>
      )}

      {result?.reuse && reusedProof(result) && (
        <div className="small muted" style={{ marginTop: 6 }}>
          {reusedProof(result)}
        </div>
      )}

      <div className="divider" />
      <div className="small muted">实际状态生成（预测/闭包/完成/失败/复用 的真实驻留，非预置）</div>
      <div className="scroll-box" style={{ marginTop: 6 }}>
        <div className="event-log">
          {events.length === 0 && <div className="muted small" style={{ padding: 8 }}>暂无事件</div>}
          {events.slice(-300).map((ev) => (
            <div key={ev.seq} className={`ev ${ev.kind}`}>
              <span className="k">{ev.kind}</span>
              <span>
                {ev.start !== undefined && ` [${ev.start},${ev.end})`}
                {ev.round !== undefined && ` 轮${ev.round}`}
                {ev.productionId && ` #${ev.productionId}`}
                {ev.kind === 'failure' && ev.failure ? ` — ${ev.failure.message}` : ''}
                {ev.message ? ` ${ev.message}` : ''}
              </span>
            </div>
          ))}
        </div>
      </div>

      {failures.length > 0 && (
        <>
          <div className="small muted" style={{ marginTop: 8 }}>
            失败跨度组合（{failures.length}
            {result?.stats.failuresTruncated ? '，已截断' : ''}）
          </div>
          <div className="scroll-box" style={{ marginTop: 6, maxHeight: 150 }}>
            {failures.map((f, i) => (
              <div key={i} className="fail-item">
                #{f.productionId} @ [{f.start},{f.end}) rhsPos={f.rhsIndex} — {f.message}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
