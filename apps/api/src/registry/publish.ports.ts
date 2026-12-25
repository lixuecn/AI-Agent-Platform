import { Injectable } from '@nestjs/common';
import type { TransactionClient } from '@agent-studio/database';

export interface InterfaceTestResult {
  passed: boolean;
  /** 09 长任务支持：端到端结果仍在后台等待 */
  pending: boolean;
  at: Date;
  /** 测试时的草稿版本：草稿之后再修改，测试结果视为过期。 */
  draftRevision: number;
  /** 测试使用的凭据版本仍是该主机当前可用的版本（替换或撤销后为 false）。 */
  credentialCurrent: boolean;
}

/** 归属验证状态：VERIFIED 为 180 天有效期内；EXPIRED 为验证过但已超期；NONE 为未验证。 */
export type OwnershipState = 'VERIFIED' | 'EXPIRED' | 'NONE';

/**
 * 提交审核与发布的外部前置条件（07 DES-003）。默认实现一律返回“未满足”，生产无法跳过检查；
 * 实际使用的是 platform-prerequisites.ts（08 归属验证与凭据）。接口测试由 09 接入。
 */
@Injectable()
export class PublishPrerequisites {
  /** 08：服务所属开发者对该主机名的归属验证状态（按主机判定）。传入 tx 时在调用方事务内读取。 */
  async ownership(
    _agentId: string,
    _host: string,
    _tx?: TransactionClient,
  ): Promise<OwnershipState> {
    return 'NONE';
  }

  /**
   * 08：此 Agent 在该主机上可用的服务凭据引用（平台保管，开发者不能指定）；未配置、已撤销或该主机无凭据返回 null。
   * 传入 tx 时锁定凭据行，与撤销串行；发布时冻结进版本。
   */
  async credentialRef(
    _agentId: string,
    _host: string,
    _tx?: TransactionClient,
  ): Promise<string | null> {
    return null;
  }

  /** 09：最近一次接口测试结果；从未测试返回 null。 */
  async latestInterfaceTest(
    _agentId: string,
    _host: string | null,
    _tx?: TransactionClient,
  ): Promise<InterfaceTestResult | null> {
    return null;
  }
}
