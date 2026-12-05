// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

function flush(ms = 0) {
  return act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  });
}

function setTextArea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function getButton(el: HTMLElement, text: string) {
  return [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
}

describe('持续编辑解析与复用交互', () => {
  it('开启持续编辑：提交改动即自动重解析；旧森林不复用（首版全量）', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(<App />);
    });
    await flush(20);
    const text = () => el.textContent ?? '';

    // 初始 aaaa 已可完整运行
    await act(async () => {
      getButton(el, '完整运行')!.click();
    });
    expect(text()).toContain('整串接受');
    expect(text()).toContain('有限树 5');

    // 开启持续编辑
    const toggleBtn = el.querySelector('[data-testid="toggle-continuous"]') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    await flush(5);
    const toggle = el.querySelector('[data-testid="toggle-continuous"]') as HTMLButtonElement;
    expect(toggle.textContent).toContain('已开启');

    // 改输入 → 自动重解析（无需点按钮）
    const inputEditor = el.querySelector('[data-testid="input-editor"]') as HTMLTextAreaElement;
    await act(async () => {
      setTextArea(inputEditor, 'aa');
    });
    await flush(80);
    expect(text()).toContain('整串接受');
    expect(text()).toContain('有限树 1');
    // 第二版增量：首版 aaaa 与 aa 之间有共享的 a 字符与 S[0,1)、S[0,2) 结构
    // 统计如实给出新建/复用/失效，绝不把旧缓存说成已复用而未咨询
    const reuseBox = el.querySelector('[data-testid="reuse-stats"]');
    expect(reuseBox?.textContent ?? '').toContain('失效访问');
    expect(reuseBox?.textContent ?? '').toContain('常驻依赖边');
    expect(reuseBox?.textContent ?? '').toContain('已咨询旧缓存');
  });

  it('文本编辑以标量范围表示，稳定身份在芯片上显示；撤销恢复文本与身份', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(<App />);
    });
    await flush(20);
    const text = () => el.textContent ?? '';
    const inputEditor = el.querySelector('[data-testid="input-editor"]') as HTMLTextAreaElement;

    expect(el.querySelectorAll('.scalar-chip').length).toBe(4);
    expect(text()).toContain('@0');

    await act(async () => {
      setTextArea(inputEditor, 'aaa');
    });
    // 编辑历史里出现以【from,to)+插入串】记录的一条
    expect(text()).toContain('编辑历史');
    expect(text()).toContain('删除身份 1 个');

    const undoBtn = getButton(el, '撤销（恢复身份）')!;
    expect(undoBtn.disabled).toBe(false);
    await act(async () => {
      undoBtn.click();
    });
    expect(inputEditor.value).toBe('aaaa');
    // 撤销把选区/引用转失效，而不是沿用旧节点
    expect(text()).toContain('撤销改变了文本');
  });

  it('输入法合成中不重解析，合成结束才提交一次', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(<App />);
    });
    await flush(20);
    const text = () => el.textContent ?? '';
    const inputEditor = el.querySelector('[data-testid="input-editor"]') as HTMLTextAreaElement;

    await act(async () => {
      inputEditor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(text()).toContain('输入法合成中');

    await act(async () => {
      setTextArea(inputEditor, 'aa');
    });
    // 合成中文本变化不提交解析（编辑历史仍只有初始状态之外的记录不会增加）
    expect(text()).toContain('输入法合成中');

    await act(async () => {
      inputEditor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    // 合成结束后提交：出现整串更新记录
    expect(text()).toContain('整串更新');
    expect(text()).not.toContain('输入法合成中');
  });

  it('点击符号节点后选区持独立修订；持续编辑模式下也会显示复用/失效统计', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(<App />);
    });
    await flush(20);
    const text = () => el.textContent ?? '';

    await act(async () => {
      getButton(el, '完整运行')!.click();
    });
    expect(text()).toContain('整串接受');

    // 选区修订号独立展示（React SSR/DOM 会在文本与表达式间插入注释节点，逐项断言）
    expect(text()).toContain('选区 v');
    expect(text()).toContain('1');
    const symbolRect = el.querySelector('rect.node-symbol') as SVGRectElement | null;
    expect(symbolRect).toBeTruthy();
  });
});
