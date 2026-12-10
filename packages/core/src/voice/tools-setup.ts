/**
 * Voice (4.18.0): what the voice tool runner needs (runner.ts). Today Chat gives it
 * (EndlessService.voiceToolsSetup: the servers of a lookup, Chat's folder and process manager, a
 * summarizer key that every write route refuses). The engine takes it through this type, so a
 * thread session needs no Chat type; without a setup a session has no MCP lookups.
 */
import type { IStructuredManager } from '../structured/manager.js';

export interface VoiceToolsSetup {
  manager: IStructuredManager;
  workDir: string;
  mcpConfigPath: () => string;
  env: () => Record<string, string>;
  revoke: () => void;
}
