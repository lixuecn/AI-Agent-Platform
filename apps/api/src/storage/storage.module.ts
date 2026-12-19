import { Global, Module } from '@nestjs/common';
import { createStorageDriver } from '@agent-studio/agent-runtime';
import { ENV, type Env } from '../config/env.js';

export const STORAGE = Symbol('STORAGE');

/** 对象存储驱动（01 DES-006 实现，此处注册为全局 provider）。 */
@Global()
@Module({
  providers: [
    { provide: STORAGE, inject: [ENV], useFactory: (env: Env) => createStorageDriver(env) },
  ],
  exports: [STORAGE],
})
export class StorageModule {}
