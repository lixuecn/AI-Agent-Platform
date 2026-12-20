import type { StorageDriver } from '@agent-studio/contracts';
import type { ImageProvider } from '../providers/image-provider';
import { ToolRegistry } from '../registry';
import { fileGenerateTool } from './file-generate';
import { imageGenerateTool } from './image-generate';
import { platformQueryTool, type PlatformQueryPort } from './platform-query';

export interface BuiltinToolDeps {
  storage: StorageDriver;
  imageProvider: ImageProvider;
  platformQuery: PlatformQueryPort;
}

/** 注册 P0 预置工具（REQ-003）。 */
export function createBuiltinRegistry(deps: BuiltinToolDeps): ToolRegistry {
  return new ToolRegistry()
    .register(fileGenerateTool({ storage: deps.storage }))
    .register(imageGenerateTool({ storage: deps.storage, provider: deps.imageProvider }))
    .register(platformQueryTool({ port: deps.platformQuery }));
}
