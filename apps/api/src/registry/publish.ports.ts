import { Injectable } from '@nestjs/common';

export interface InterfaceTestResult {
  passed: boolean;
  at: Date;
  /** 测试时的草稿版本：草稿之后再修改，测试结果视为过期。 */
  draftRevision: number;
}

/**
 * 提交审核的外部前置条件（07 DES-003）。归属验证与凭据由 08 提供，接口测试由 09 提供；
 * 在它们接入前，默认实现一律返回“未满足”，因此生产环境无法跳过这些检查。
 * 08/09 完成后替换为读取各自数据的实现。
 */
@Injectable()
export class PublishPrerequisites {
  /** 08：主机的归属验证通过时间；未验证返回 null。 */
  async ownershipVerifiedAt(_agentId: string, _host: string): Promise<Date | null> {
    return null;
  }

  /**
   * 08：此 Agent 已配置且有效的服务访问凭据引用（平台侧保管，开发者不能指定）；未配置返回 null。
   * 发布时冻结进版本。
   */
  async credentialRef(_agentId: string): Promise<string | null> {
    return null;
  }

  /** 09：最近一次接口测试结果；从未测试返回 null。 */
  async latestInterfaceTest(_agentId: string): Promise<InterfaceTestResult | null> {
    return null;
  }
}
