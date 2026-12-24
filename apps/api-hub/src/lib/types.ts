export const gateways = ["fal", "monid", "treg"] as const;
export type Gateway = (typeof gateways)[number];
export type Field = {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enum?: (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};
export type Endpoint = {
  routeId: string;
  gateway: Gateway;
  nativeId: string;
  operation: string;
  // The provider named by the catalog can be a reseller. Never infer the operator from a model brand.
  provider: string;
  // Display name from the catalog. Never used for matching, billing or approval.
  providerName?: string;
  inferenceProvider?: string | null;
  biller: string;
  model?: string;
  version?: string;
  name: string;
  description: string;
  limitations: string[];
  outputSummary?: string;
  fields: Field[];
  identity?: string[];
  supported: boolean;
  priceUsd: number | null;
  priceBasis?: { type: "per_call" | "per_success"; unit: "call"; per: 1; varies?: boolean };
  unit: string;
  fixed: boolean;
  // Only a live, authenticated Monid inspection may set this flag.
  platformBillingConfirmed?: boolean;
  method?: string;
  upstreamPath?: string;
};
export type Policy = {
  dailyUsd: number | null;
  weeklyUsd: number | null;
  autoBelowUsd: number;
  allowReads: boolean;
  paused: boolean;
  timeZone: string;
};
export type Input = Record<string, string | number | boolean>;
export type RunStatus =
  | "approval"
  | "rejected"
  | "submitting"
  | "pending"
  | "ok"
  | "failed"
  | "unknown"
  | "expired";
// Highest reported charges are in microdollars. They are evidence, never a final debit.
export type MonidEvidence = {
  monidDispatchPossible: boolean;
  monidCeilingLost: boolean;
  monidGatewayMax: number;
  monidVendorMax: number;
  monidWorkspaceMayCharge: boolean;
};
export type Outcome = {
  status: "pending" | "ok" | "failed" | "unknown";
  actual: number | null;
  remoteId?: string;
  monidEvidence?: Partial<MonidEvidence>;
  provider?: string;
  biller?: string;
  data?: unknown;
};
