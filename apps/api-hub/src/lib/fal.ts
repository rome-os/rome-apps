import { z } from "@rome-os/app-runtime";
import {
  dollars,
  fieldSchema,
  intersectParam,
  object,
  id,
  modelInfo,
  makeRoute,
  operation,
  record,
  RequestError,
  text,
} from "./common.js";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import { query, request, UpstreamError } from "./http.js";

const image = "fal-ai/flux/schnell";
export function fal(value: unknown): Endpoint {
  const row = record(value),
    meta = record(row.metadata),
    nativeId = text(row.endpoint_id);
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(nativeId) || nativeId.includes(".."))
    throw new RequestError("Unknown fal endpoint.");
  const category = text(meta.category),
    name = text(meta.display_name) || nativeId;
  const mode = nativeId.split("/").at(-1);
  const supported = nativeId === image && meta.status === "active" && category === "text-to-image";
  const fields: Field[] = supported
    ? [
        {
          name: "prompt",
          type: "string",
          required: true,
          maxLength: 2000,
          description: "One 512 × 512 image. Text only.",
        },
      ]
    : [];
  const family = modelInfo(name, nativeId);
  const version = name.match(/(?:^|[ .-])v?(\d+\.\d+)(?:\s|$)/i)?.[1];
  return {
    gateway: "fal",
    routeId: makeRoute("fal", nativeId),
    nativeId,
    model: family.model ?? name,
    version: family.version ?? version,
    operation: operation(
      category === "text-to-image"
        ? "image.generate.text"
        : category === "text-to-video"
          ? "video.generate.text"
          : mode === "reference-to-video"
            ? "video.generate.reference"
            : category === "image-to-video"
              ? "video.generate.image"
              : "model." + (category || "inference"),
    ),
    name,
    provider: "unknown",
    inferenceProvider: null,
    biller: "fal",
    description:
      text(meta.description) ||
      (supported ? "Generate one 512 × 512 image from a text prompt." : "No summary supplied by fal."),
    fields,
    supported,
    priceUsd: null,
    fixed: false,
    unit: "unknown",
    limitations: [
      "Account prices are estimates. Generation requires confirmation without hard spending limits.",
    ],
    outputSummary: supported ? "One image URL" : undefined,
  };
}
export async function falPage(q: string, cursor?: string) {
  const { row } = await request(
    "fal",
    "/v1/models" + query({ limit: q ? "20" : "100", ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) }),
  );
  return {
    rows: z.array(z.unknown()).parse(row.models),
    cursor: row.has_more ? text(row.next_cursor) || null : null,
  };
}
const rate = z.object({
  endpoint_id: z.string(),
  unit_price: dollars,
  unit: z.string().trim().min(1).max(100),
  currency: z.literal("USD"),
});
export async function falPrices(nativeIds: string[], key: string) {
  const params = new URLSearchParams();
  for (const nativeId of nativeIds) params.append("endpoint_id", nativeId);
  const { row } = await request("fal", "/v1/models/pricing?" + params, key);
  const prices = new Map<string, { priceUsd: number; unit: string }>();
  // A partial or out-of-order reply must not move a quote to a different model.
  for (const raw of z.array(z.unknown()).parse(row.prices)) {
    const price = rate.safeParse(raw).data;
    if (price) prices.set(price.endpoint_id, { priceUsd: price.unit_price, unit: price.unit });
  }
  return prices;
}
export async function checkFal(key: string) {
  if (!(await falPrices([image], key)).has(image)) throw new RequestError("No USD price for this model.");
}
const fixedInputs = { num_images: 1, image_size: { width: 512, height: 512 }, enable_safety_checker: true };
// Only interpret the small subset of the published schema needed for this fixed payload.
const metadata = {
  title: z.unknown().optional(),
  description: z.unknown().optional(),
  default: z.unknown().optional(),
  examples: z.unknown().optional(),
  example: z.unknown().optional(),
};
const numberConstraint = z.strictObject({
  ...metadata,
  type: z.enum(["integer", "number"]).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  multipleOf: z.number().positive().optional(),
  enum: z.array(z.number()).optional(),
  const: z.number().optional(),
});
function permitsNumber(raw: unknown, n: number) {
  const spec = numberConstraint.safeParse(raw).data;
  return (
    !!spec &&
    n >= (spec.minimum ?? -Infinity) &&
    n <= (spec.maximum ?? Infinity) &&
    n > (spec.exclusiveMinimum ?? -Infinity) &&
    n < (spec.exclusiveMaximum ?? Infinity) &&
    (spec.multipleOf == null || Number.isInteger(n / spec.multipleOf)) &&
    (spec.const == null || spec.const === n) &&
    (!spec.enum || spec.enum.includes(n))
  );
}
const sizeConstraint = z.strictObject({
  ...metadata,
  "x-fal-order-properties": z.array(z.string()).optional(),
  type: z.literal("object").optional(),
  $ref: z.string().optional(),
  anyOf: z.array(z.unknown()).min(1).max(12).optional(),
  required: z.array(z.string()).optional(),
  enum: z.array(object).optional(),
  properties: object.optional(),
  additionalProperties: z.boolean().optional(),
});
// Support the model's inline size schema and its local ImageSize reference. Never fetch schema URLs.
function permitsSize(raw: unknown, schemas: Record<string, unknown>, depth = 0): boolean {
  if (depth > 3) return false;
  const spec = sizeConstraint.safeParse(raw).data;
  if (!spec) return false;
  if (spec.$ref != null) {
    const name = spec.$ref.match(/^#\/components\/schemas\/([\w.-]+)$/)?.[1];
    if (!name || !permitsSize(schemas[name], schemas, depth + 1)) return false;
  }
  if (spec.anyOf && !spec.anyOf.some((s) => permitsSize(s, schemas, depth + 1))) return false;
  const size = fixedInputs.image_size;
  if (spec.required?.some((k) => !Object.hasOwn(size, k))) return false;
  if (
    spec.enum &&
    !spec.enum.some((v) => v.width === size.width && v.height === size.height && Object.keys(v).length === 2)
  )
    return false;
  const props = spec.properties ?? {};
  return Object.entries(size).every(([name, n]) =>
    Object.hasOwn(props, name) ? permitsNumber(props[name], n) : spec.additionalProperties !== false,
  );
}
const promptConstraint = z.strictObject({ ...metadata, ...fieldSchema.shape }).pipe(fieldSchema);
const safetyConstraint = z
  .strictObject({
    ...metadata,
    type: z.literal("boolean").optional(),
    const: z.literal(true).optional(),
    enum: z
      .array(z.boolean())
      .refine((choices) => choices.includes(true))
      .optional(),
  })
  .optional();
const inputConstraint = z.strictObject({
  ...metadata,
  "x-fal-order-properties": z.array(z.string()).optional(),
  type: z.literal("object").optional(),
  required: z.array(z.string()),
  properties: object,
  additionalProperties: z.boolean().optional(),
  minProperties: z.number().int().nonnegative().optional(),
  maxProperties: z.number().int().nonnegative().optional(),
});
const payloadKeys = ["prompt", ...Object.keys(fixedInputs)];
function permitsPayload(schema: unknown, schemas: Record<string, unknown>) {
  const spec = inputConstraint.safeParse(schema).data;
  if (
    !spec ||
    spec.required.some((k) => !payloadKeys.includes(k)) ||
    payloadKeys.length < (spec.minProperties ?? 0) ||
    payloadKeys.length > (spec.maxProperties ?? Infinity)
  )
    return false;
  const props = spec.properties;
  if (spec.additionalProperties === false && payloadKeys.some((k) => !Object.hasOwn(props, k))) return false;
  return (
    permitsNumber(props.num_images, fixedInputs.num_images) &&
    permitsSize(props.image_size, schemas) &&
    safetyConstraint.safeParse(props.enable_safety_checker).success
  );
}
export async function inspectFal(e: Endpoint, key?: string) {
  const { row } = await request(
    "fal",
    "/v1/models" + query({ endpoint_id: e.nativeId, expand: "openapi-3.0" }),
  );
  const raw = record(z.array(z.unknown()).parse(row.models)[0]),
    entry = fal(raw);
  if (entry.nativeId !== e.nativeId) throw new RequestError("fal endpoint changed.");
  const open = record(raw.openapi),
    schemas = record(record(open.components).schemas);
  const schema = record(
    entry.supported
      ? schemas.FluxSchnellInput
      : Object.entries(schemas).find(([name]) => name.endsWith("Input"))?.[1],
  );
  const props = record(schema.properties);
  if (entry.supported) {
    // A component can outlive the operation that used it. Verify the actual POST contract.
    const operation = record(record(record(open.paths)["/" + image]).post);
    const body = record(operation.requestBody);
    const media = record(record(body.content)["application/json"]);
    const reviewedBody =
      z.strictObject({ $ref: z.literal("#/components/schemas/FluxSchnellInput") }).safeParse(media.schema)
        .success && body.$ref === undefined;
    const prompt = promptConstraint.safeParse(props.prompt).data;
    const reviewed = entry.fields[0]!;
    const field =
      prompt &&
      intersectParam(
        { ...prompt, name: "prompt", required: true, description: reviewed.description },
        reviewed,
      );
    entry.fields = field ? [field] : [];
    entry.supported = reviewedBody && !!field && permitsPayload(schema, schemas);
  } else
    entry.fields = Object.entries(props)
      .slice(0, 24)
      .map(([name, p]) => ({
        name,
        type: text(record(p).type) || "object",
        description: text(record(p).description),
        required: Array.isArray(schema.required) && schema.required.includes(name),
      }));
  if (key) {
    const prices = await falPrices([e.nativeId], key).catch(() => null);
    const price = prices?.get(e.nativeId);
    if (price) Object.assign(entry, price);
  }
  if (entry.supported && !/^(mega[ -]?pixels?|images?)$/i.test(entry.unit)) entry.priceUsd = null;
  return { entry, schema };
}
export async function runFal(e: Endpoint, key: string, input: Input, remote?: string): Promise<Outcome> {
  if (e.nativeId !== image) throw new RequestError("Unsupported model.");
  if (!remote) {
    try {
      const { row } = await request("queue", "/" + image, key, {
        prompt: input.prompt,
        ...fixedInputs,
      });
      return { status: "pending", remoteId: id.parse(row.request_id), actual: null };
    } catch (error) {
      // Authentication failed before acceptance. A later polling failure says nothing about the job.
      if (error instanceof UpstreamError && error.upstreamStatus === 401)
        return { status: "failed", actual: 0 };
      throw error;
    }
  }
  const path = "/fal-ai/flux/requests/" + id.parse(remote);
  const { row } = await request("queue", path + "/status", key);
  if (row.request_id !== remote) throw new RequestError("Unexpected request identity.");
  if (row.status !== "COMPLETED") return { status: "pending", remoteId: remote, actual: null };
  // A runner may already have billed GPU time even when generation fails.
  if (text(row.error)) return { status: "failed", remoteId: remote, actual: null };
  if (row.error != null || row.error_type != null)
    return { status: "unknown", remoteId: remote, actual: null };
  try {
    const { data } = await request("queue", path, key);
    return { status: "ok", data, remoteId: remote, actual: null };
  } catch (error) {
    // Only the result lookup after a matched completion can confirm missing
    // output or a terminal model error. Neither establishes the final charge.
    if (error instanceof UpstreamError) {
      if (error.upstreamStatus === 404) return { status: "unknown", remoteId: remote, actual: null };
      if (error.upstreamStatus === 422 || error.upstreamStatus === 499)
        return { status: "failed", remoteId: remote, actual: null };
    }
    throw error;
  }
}
