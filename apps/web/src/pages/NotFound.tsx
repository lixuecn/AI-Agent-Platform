import { Button, Result } from 'antd';
import { Link } from 'react-router-dom';
import { usePageTitle } from '../lib/use-page-title';

export function NotFound() {
  usePageTitle('页面不存在');
  return (
    <Result
      status="404"
      title="页面不存在"
      subTitle="你访问的页面可能已被移动或删除。"
      extra={
        <Link to="/">
          <Button type="primary">返回首页</Button>
        </Link>
      }
    />
  );
}
