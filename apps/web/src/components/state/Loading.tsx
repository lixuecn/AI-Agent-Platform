import { Flex, Spin } from 'antd';

export function Loading({ tip = '加载中…' }: { tip?: string }) {
  return (
    <Flex
      vertical
      align="center"
      justify="center"
      gap={12}
      style={{ padding: 48 }}
      role="status"
      aria-live="polite"
    >
      <Spin />
      <span>{tip}</span>
    </Flex>
  );
}
