export interface BridgeDownLogOptions {
  /** Time between two summary lines while the bridge stays down (default 60 s). */
  intervalMs?: number;
  nowMs?: () => number;
  log?: (line: string) => void;
}

export interface BridgeDownLog {
  /** A request or upgrade to the bridge failed with `code` (a Node error code). */
  failed(code?: unknown): void;
  /** The bridge answered (any HTTP answer or a WebSocket upgrade). */
  answered(): void;
}

export function createBridgeDownLog(options?: BridgeDownLogOptions): BridgeDownLog;
