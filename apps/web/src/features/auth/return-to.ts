export const DEFAULT_AFTER_LOGIN = '/dashboard';

/** 02 REQ-002.03：returnTo 只接受站内相对路径，防止开放重定向。 */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\'))
    return DEFAULT_AFTER_LOGIN;
  // 去掉控制字符，避免浏览器把 /\t/evil.com 之类解析成外部地址
  if ([...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch === '\\')) return DEFAULT_AFTER_LOGIN;
  return value;
}

export function loginPathFor(pathWithSearch: string): string {
  return `/login?returnTo=${encodeURIComponent(pathWithSearch)}`;
}
