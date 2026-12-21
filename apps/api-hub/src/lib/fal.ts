import { z } from "@rome-os/app-runtime";
import { id, modelInfo, makeRoute, money, operation, record, RequestError, text } from "./common.js";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import { query, request } from "./http.js";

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
async function pricing(nativeId: string, key: string) {
  const { row } = await request("fal", "/v1/models/pricing" + query({ endpoint_id: nativeId }), key);
  const price = z
    .array(
      z.object({ endpoint_id: z.string(), unit_price: z.number(), unit: z.string(), currency: z.string() }),
    )
    .parse(row.prices)
    .find((p) => p.endpoint_id === nativeId);
  if (!price || price.currency !== "USD") throw new RequestError("No USD price for this model.");
  return { priceUsd: money(price.unit_price), unit: price.unit };
}
export async function checkFal(key: string) {
  await pricing(image, key);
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
  const schema = record(Object.entries(schemas).find(([name]) => name.endsWith("Input"))?.[1]);
  const props = record(schema.properties);
  if (entry.supported)
    entry.supported =
      record(props.prompt).type === "string" &&
      !!props.image_size &&
      !!props.num_images &&
      Array.isArray(schema.required) &&
      schema.required.every((k) => k === "prompt");
  else
    entry.fields = Object.entries(props)
      .slice(0, 24)
      .map(([name, p]) => ({
        name,
        type: text(record(p).type) || "object",
        description: text(record(p).description),
        required: Array.isArray(schema.required) && schema.required.includes(name),
      }));
  if (key) {
    const price = await pricing(e.nativeId, key).catch(() => null);
    if (price) Object.assign(entry, price);
  }
  if (entry.supported && !/^(mega[ -]?pixels?|images?)$/i.test(entry.unit)) entry.priceUsd = null;
  return { entry, schema };
}
export async function runFal(e: Endpoint, key: string, input: Input, remote?: string): Promise<Outcome> {
  if (e.nativeId !== image) throw new RequestError("Unsupported model.");
  if (!remote) {
    const { row } = await request("queue", "/" + image, key, {
      prompt: input.prompt,
      num_images: 1,
      image_size: { width: 512, height: 512 },
      enable_safety_checker: true,
    });
    return { status: "pending", remoteId: id.parse(row.request_id), actual: null };
  }
  const path = "/fal-ai/flux/requests/" + id.parse(remote);
  const { row } = await request("queue", path + "/status", key);
  if (row.request_id !== remote) throw new RequestError("Unexpected request identity.");
  if (row.status !== "COMPLETED") return { status: "pending", remoteId: remote, actual: null };
  if (row.error) return { status: "failed", remoteId: remote, actual: null };
  const { data } = await request("queue", path, key);
  return { status: "ok", data, remoteId: remote, actual: null };
}
