// 测试环境初始化：自动向全局注入内存版 IndexedDB（jsdom 不自带），并启用 React act
import 'fake-indexeddb/auto';

// 与使用方无关的“危险”定时器：IDB 请求在这些测试环境里可能永远不派发事件，
// 因此不能让它阻塞 React act。把默认超时调到很短的开发值即可让 UI 测试稳定。

if (typeof window !== 'undefined') {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}
