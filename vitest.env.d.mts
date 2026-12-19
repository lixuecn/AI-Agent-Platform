/** 读取仓库根目录 .env，已存在的进程环境变量优先。 */
export declare function rootEnv(): Record<string, string>;
/** 确认测试 Redis 与应用 Redis 不是同一个库（规范化主机、端口、库号后比较）。 */
export declare function assertIsolatedRedis(testUrl: string | undefined, appUrl: string | undefined): string;
