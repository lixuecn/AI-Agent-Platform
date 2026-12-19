import type { ThemeConfig } from 'antd';

/** 全局视觉主题：靛蓝主色、较大圆角、浅色界面。 */
export const BRAND = {
  primary: '#2f5bff',
  primaryDark: '#1f3fd1',
  accent: '#7c5cff',
  gradient: 'linear-gradient(135deg, #2f5bff 0%, #7c5cff 60%, #e15bd8 100%)',
  bg: '#f7f8fb',
  border: 'rgba(15, 23, 42, 0.07)',
  text: '#0f172a',
  textSecondary: '#64748b',
};

export const theme: ThemeConfig = {
  token: {
    colorPrimary: BRAND.primary,
    colorInfo: BRAND.primary,
    colorLink: BRAND.primary,
    colorText: BRAND.text,
    colorTextSecondary: BRAND.textSecondary,
    colorBgLayout: BRAND.bg,
    colorBorderSecondary: BRAND.border,
    borderRadius: 10,
    borderRadiusLG: 14,
    controlHeight: 38,
    controlHeightLG: 44,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  },
  components: {
    Layout: {
      headerBg: '#ffffff',
      headerHeight: 64,
      headerPadding: '0 32px',
      footerBg: 'transparent',
      bodyBg: BRAND.bg,
    },
    Menu: {
      itemBg: 'transparent',
      horizontalItemSelectedColor: BRAND.primary,
      activeBarHeight: 2,
      itemPaddingInline: 14,
    },
    Card: { headerFontSize: 16 },
    Button: { primaryShadow: '0 4px 14px rgba(79, 70, 229, 0.25)', fontWeight: 500 },
  },
};
