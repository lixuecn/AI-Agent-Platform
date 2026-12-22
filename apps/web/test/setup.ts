import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

afterEach(() => cleanup());

// 全量测试（turbo 并行）负载高时，antd 渲染与多次请求可能超过默认 1 秒的 waitFor/findBy 上限
configure({ asyncUtilTimeout: 3000 });

// antd 依赖 matchMedia，jsdom 未实现
if (!window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

// antd Anchor 等组件依赖 ResizeObserver，jsdom 未实现
if (!('ResizeObserver' in window)) {
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
