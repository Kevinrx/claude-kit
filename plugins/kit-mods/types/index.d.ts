export type KitModsLimit = { kind: string; percentUsed: number; resetsAt?: string };
export type KitModsContext = { tokens: number; window: number; percent: number };

declare module 'claude-code' {
  interface PluginState {
    'kit-mods': {
      limits: KitModsLimit[];
      context: KitModsContext | null;
    };
  }
}
