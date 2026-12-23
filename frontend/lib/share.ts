import type { LanguageId } from "@/lib/trace/types";
import { LANGUAGES } from "@/lib/languages/registry";

/**
 * Shareable links: the program lives entirely in the URL fragment
 * (`#s=<base64url(deflate(json))>`), so it is never sent to any server.
 */
export interface SharedProgram {
  language: LanguageId;
  code: string;
  stdin: string;
}

const PREFIX = "#s=";
const MAX_CODE = 200_000;

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pipe(bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}

export async function encodeShare(p: SharedProgram): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify({ l: p.language, c: p.code, i: p.stdin || undefined }));
  const packed = await pipe(json, new CompressionStream("deflate-raw"));
  return `${location.origin}${location.pathname}${PREFIX}${toB64Url(packed)}`;
}

/** Reads a program from the current URL fragment; null when absent or malformed. */
export async function decodeShareFromLocation(): Promise<SharedProgram | null> {
  if (typeof location === "undefined" || !location.hash.startsWith(PREFIX)) return null;
  try {
    const raw = await pipe(fromB64Url(location.hash.slice(PREFIX.length)), new DecompressionStream("deflate-raw"));
    const o = JSON.parse(new TextDecoder().decode(raw)) as { l?: unknown; c?: unknown; i?: unknown };
    if (typeof o.l !== "string" || !(o.l in LANGUAGES) || typeof o.c !== "string" || o.c.length > MAX_CODE) return null;
    return { language: o.l as LanguageId, code: o.c, stdin: typeof o.i === "string" ? o.i : "" };
  } catch {
    return null;
  }
}
