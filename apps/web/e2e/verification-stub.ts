import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 08：E2E 的归属验证桩文件（API 以 VERIFICATION_STUB_FILE 读取）。 */
export const VERIFICATION_STUB_FILE = path.resolve(
  import.meta.dirname,
  '../../../.local/e2e-verification-stub.json',
);

export function writeVerificationStub(stub: {
  dns?: Record<string, string[]>;
  http?: Record<string, string>;
}): void {
  mkdirSync(path.dirname(VERIFICATION_STUB_FILE), { recursive: true });
  writeFileSync(VERIFICATION_STUB_FILE, JSON.stringify(stub));
}
