export const gateways = ["fal", "monid", "treg"] as const;
export type Gateway = (typeof gateways)[number];
export type Field = {
  // Unique within the endpoint. `key` keeps the published name if two slots share one.
  name: string;
  key?: string;
  in: "path" | "query" | "body";
  // The value is the entire request body, not one of its properties.
  whole?: true;
  // string, integer, number, boolean, or json for nested and mixed values.
  type: string;
  required: boolean;
  // Null is a value of its own here, often one that clears a setting. It is not the same as no value.
  nullable?: true;
  // An empty text or list would be lost here, or would not name anything.
  nonEmpty?: true;
  // A PDF address here would return a file that API Hub cannot keep whole.
  noPdf?: true;
  description?: string;
  example?: unknown;
  default?: unknown;
  schema?: unknown;
  // Identifies the full definition, or its default, if that is too long to keep here.
  schemaDigest?: string;
  enum?: (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  // The value must be strictly above or below these.
  above?: number;
  below?: number;
  minLength?: number;
  maxLength?: number;
};
// Each entry names the subject on its own. Inputs that only work together form one entry.
export type Identity = (string | string[])[];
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
  // Another tool that has to be called for the result of this one.
  followUp?: string;
  // It sells a quantity that the caller chooses, at this price for each. Without the name of the
  // input that holds the quantity, the total is unknown.
  purchase?: { usd: number; field?: string };
  // The response header that names what was created, if the body does not.
  resultHeader?: string;
  fields: Field[];
  // At least one of these inputs is needed.
  identity?: Identity;
  // False until the platform's input contract has been read.
  detailed: boolean;
  // What the platform says the call does. Anything it leaves open stays unknown.
  effect: "read" | "write" | "unknown";
  // It works on something the connected account owns, so it is not a public read.
  private?: true;
  supported: boolean;
  unsupportedReason?: "retired" | "inputs" | "files" | "output";
  priceUsd: number | null;
  // The platform publishes this as the lowest price. Some inputs cost more.
  startingPrice?: true;
  priceBasis?: { type: "per_call" | "per_success"; unit: "call"; per: 1; varies?: boolean };
  unit: string;
  fixed: boolean;
  // Only a live, authenticated Monid inspection may set this flag.
  platformBillingConfirmed?: boolean;
  method?: string;
  // How the platform wants a list in the query string. Repeated parameters when unset.
  arrayEncoding?: "comma" | "json";
  upstreamPath?: string;
};
// What the requested quantity costs. Undefined if this is no purchase, null if it cannot be told.
export function purchaseTotal(e: Pick<Endpoint, "purchase">, input: Input) {
  if (!e.purchase) return undefined;
  const quantity = e.purchase.field === undefined ? undefined : input[e.purchase.field];
  if (typeof quantity !== "number" || !(quantity > 0)) return null;
  const total = Math.ceil(Number((quantity * e.purchase.usd * 1e6).toFixed(3))) / 1e6;
  return total <= 1000000 ? total : null;
}
// Whether a value says anything. An empty text or list does not name a subject.
export const filled = (value: unknown) =>
  typeof value === "string"
    ? !!value.trim()
    : Array.isArray(value)
      ? value.length > 0
      : value !== undefined && value !== null;
export const identified = (identity: Identity | undefined, input: Input) =>
  !identity?.length ||
  identity.some((entry) => [entry].flat().every((k) => Object.hasOwn(input, k) && filled(input[k])));
// Written the way a person would read it: "ats + board".
export const identityNames = (identity: Identity) => identity.map((entry) => [entry].flat().join(" + "));
// Charges that the price of a call leaves out. Shown wherever a call is confirmed.
export const ongoingNote = "This can add rent or usage charges that the call price leaves out.";
export const unreadNote = "Monid's resource prices could not be read, so later charges are unknown.";
export const paymentNote = "This involves a payment, refund or fee that the call price leaves out.";
export const routeNote = "treg's default route can add checks or lookups, each at its own price: ";
export const usageNote = "The final cost can differ from the price shown";
export const priceNote = "The platform says this about the price: ";
export const inputNote = "The platform says this input changes the price: ";
export const includedFeeNote = "The price shown is an estimate that already includes a flat fee: ";
export const tableNote = "The inputs set the price: ";
export const feeNote = "Each call also costs a flat fee: ";
export const laterNote = "The platform says this about later charges: ";
export const overflowNote = "If treg's own account is full, it can relay the call at a higher price: ";
export const extraCharges = (limitations: string[]) =>
  limitations.filter(
    (note) =>
      note === ongoingNote ||
      note === unreadNote ||
      note === paymentNote ||
      note.startsWith(usageNote) ||
      note.startsWith(priceNote) ||
      note.startsWith(feeNote) ||
      note.startsWith(tableNote) ||
      note.startsWith(includedFeeNote) ||
      note.startsWith(inputNote) ||
      note.startsWith(routeNote) ||
      note.startsWith(laterNote) ||
      note.startsWith(overflowNote),
  );
export const followUpNote =
  "The result has to be fetched afterwards with another treg tool. API Hub may not be able to run it, so you may need treg itself: ";
// The largest request the dashboard API accepts.
export const maxRequestBytes = 65536;
export type Policy = {
  dailyUsd: number | null;
  weeklyUsd: number | null;
  autoBelowUsd: number;
  allowReads: boolean;
  paused: boolean;
  timeZone: string;
};
export type InputValue = string | number | boolean | null | unknown[] | Record<string, unknown>;
export type Input = Record<string, InputValue>;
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
  monidReportedMax: number;
  monidWorkspaceMayCharge: boolean;
};
export type Outcome = {
  status: "pending" | "ok" | "failed" | "unknown";
  actual: number | null;
  remoteId?: string;
  // Seconds the platform asks to wait before the next status check.
  retryAfter?: number;
  // Microdollars the platform holds for a pending job. This is not a charge.
  reserved?: number;
  // Microdollars that this check cost by itself, whatever becomes of the job.
  pollCost?: number;
  monidEvidence?: Partial<MonidEvidence>;
  provider?: string;
  biller?: string;
  data?: unknown;
};
