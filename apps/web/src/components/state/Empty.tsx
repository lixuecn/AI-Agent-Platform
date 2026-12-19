import { Empty as AntEmpty } from 'antd';
import type { ReactNode } from 'react';

export function Empty({
  description = '暂无数据',
  action,
}: {
  description?: string;
  action?: ReactNode;
}) {
  return (
    <AntEmpty description={description} style={{ padding: 48 }}>
      {action}
    </AntEmpty>
  );
}
