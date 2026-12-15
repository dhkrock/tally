// What the page and the worker say to each other.

import type { Encoding } from "./engine/encoding";
import type { Suggestion } from "./engine/profile";
import type { PartExtra, ReconConfig, ReconResult } from "./engine/reconcile";

export interface SideOptions {
  delimiter: string;
  hasHeader: boolean;
  encoding: Encoding;
}

export interface Preview extends SideOptions {
  name: string;
  size: number;
  headers: string[];
  rows: string[][];
  binary: boolean;
}

export type ToWorker =
  | { type: "preview"; id: number; left: File; right: File; leftOpts?: Partial<SideOptions>; rightOpts?: Partial<SideOptions> }
  | { type: "sample"; id: number; rows: number; cores?: number }
  | { type: "run"; id: number; left: File; right: File; leftOpts: SideOptions; rightOpts: SideOptions; config: ReconConfig; cores?: number }


export type FromWorker =
  | { type: "preview"; id: number; left: Preview; right: Preview; suggestion: Suggestion }
  | { type: "sample"; id: number; left: File; right: File }
  | { type: "progress"; id: number; phase: "left" | "right"; done: number; total: number; rows: number }
  | { type: "done"; id: number; result: ReconResult; ms: number }
  | { type: "error"; id: number; message: string };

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
