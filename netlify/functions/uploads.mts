import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";

export default async (req: Request, context: Context) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed.", { status: 405 });
  }
  const key = context.params.key || "";
  if (!/^[a-f0-9-]+\.(?:png|jpg|webp)$/.test(key)) {
    return new Response("Not found", { status: 404 });
  }
  const store = getStore("book-covers");
  const entry = await store.getWithMetadata(key, { type: "arrayBuffer" });
  if (entry === null) {
    return new Response("Not found", { status: 404 });
  }
  const fallbackType = key.endsWith(".png") ? "image/png" : key.endsWith(".webp") ? "image/webp" : "image/jpeg";
  const contentType = typeof entry.metadata?.contentType === "string" ? entry.metadata.contentType : fallbackType;
  return new Response(req.method === "HEAD" ? null : entry.data, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff"
    }
  });
};

export const config: Config = {
  path: "/uploads/:key",
  method: ["GET", "HEAD"]
};
