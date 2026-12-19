import { CheckCircleFilled } from '@ant-design/icons';
import { Flex, Typography } from 'antd';
import type { ReactNode } from 'react';

const POINTS = [
  '海量现成 Agent，开箱即用',
  '任务异步执行，过程实时可见',
  '按实际用量结算，成果验收后付费',
];

/** 登录/注册等页面的左右分栏卡片：左侧品牌介绍（窄屏隐藏），右侧表单。 */
export function AuthCard({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="auth-shell glass">
      <aside className="auth-aside" aria-hidden>
        <Typography.Title level={2} style={{ color: '#fff', marginTop: 0 }}>
          欢迎来到
          <br />
          Agent Studio
        </Typography.Title>
        <Typography.Paragraph
          style={{ color: 'rgba(255,255,255,0.85)', fontSize: 15, marginBottom: 32 }}
        >
          创建、发布和复用 AI Agent，让它们替你把事情做完。
        </Typography.Paragraph>
        <Flex vertical gap={14}>
          {POINTS.map((p) => (
            <Flex key={p} gap={10} align="center" style={{ fontSize: 15 }}>
              <CheckCircleFilled style={{ color: '#fff', opacity: 0.9 }} />
              <span>{p}</span>
            </Flex>
          ))}
        </Flex>
      </aside>
      <div className="auth-main">
        <Typography.Title level={3} style={{ marginTop: 0, marginBottom: subtitle ? 4 : 24 }}>
          {title}
        </Typography.Title>
        {subtitle && (
          <Typography.Paragraph type="secondary" style={{ marginBottom: 24 }}>
            {subtitle}
          </Typography.Paragraph>
        )}
        {children}
        {footer && <div style={{ marginTop: 20, color: '#64748b' }}>{footer}</div>}
      </div>
    </div>
  );
}
