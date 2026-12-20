/** 工具生成的产物描述（04 DES-003）。文件本体在对象存储中，只通过 storageKey 引用。 */
export interface ArtifactDescriptor {
  storageKey: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  /** 模拟供应商生成的占位产物。 */
  simulated?: boolean;
}
