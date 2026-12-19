import { Result } from 'antd';

export function Forbidden({ message = '你没有权限访问此页面' }: { message?: string }) {
  return <Result status="403" title="无权限" subTitle={message} />;
}
