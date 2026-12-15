// What the page and the worker say to each other.

import type { Suggestion } from "./engine/profile";
import type { PartExtra, ReconConfig, ReconResult } from "./engine/reconcile";

export interface SideOptions {
  delimiter: string;
  hasHeader: boolean;
}

export interface Preview extends SideOptions {
  name: string;
  size: number;
  headers: string[];
  rows: string[][];
  binary: boolean;
}

export type ToWorker =
  | { type: "preview"; left: File; right: File; leftOpts?: Partial<SideOptions>; rightOpts?: Partial<SideOptions> }
  | { type: "sample"; rows: number; cores?: number }
  | { type: "run"; left: File; right: File; leftOpts: SideOptions; rightOpts: SideOptions; config: ReconConfig; cores?: number }
  | { type: "cancel" }
  | { type: "export" };

export type FromWorker =
  | { type: "preview"; left: Preview; right: Preview; suggestion: Suggestion }
  | { type: "sample"; left: File; right: File }
  | { type: "progress"; phase: "left" | "right"; done: number; total: number; rows: number }
  | { type: "done"; result: ReconResult; ms: number }
  | { type: "cancelled" }
  | { type: "export"; blob: Blob }
  | { type: "error"; message: string };

/** Between the worker and the helpers it starts for a big run (see part.ts). */
export type PartTo = {
  left: File;
  right: File;
  leftOpts: SideOptions;
  rightOpts: SideOptions;
  config: ReconConfig;
  index: number;
  count: number;
};

export type PartFrom =
  | { type: "progress"; done: number; rows: number }
  | { type: "done"; result: ReconResult; extra: PartExtra }
  | { type: "error"; message: string };

/** Between the worker and the sample generators (see gen.ts). */
export type GenTo = { rows: number; blocks: number[] };
export type GenFrom = { block: number; left: Uint8Array; right: Uint8Array };
