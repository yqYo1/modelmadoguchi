import type {
  IRContentPart,
  IRImagePart,
  IRReasoningPart,
  IRResultContentPart,
  IRTextPart,
  IRToolCallPart,
  IRToolResultPart,
} from "./types";

export function isTextPart(part: IRContentPart): part is IRTextPart {
  return part.type === "text";
}

export function isImagePart(part: IRContentPart): part is IRImagePart {
  return part.type === "image";
}

export function isReasoningPart(part: IRContentPart): part is IRReasoningPart {
  return part.type === "reasoning";
}

export function isToolCallPart(part: IRContentPart): part is IRToolCallPart {
  return part.type === "tool_call";
}

export function isToolResultPart(part: IRContentPart): part is IRToolResultPart {
  return part.type === "tool_result";
}

export function textParts(parts: readonly IRContentPart[]): IRTextPart[] {
  return parts.filter(isTextPart);
}

export function imageParts(parts: readonly IRContentPart[]): IRImagePart[] {
  return parts.filter(isImagePart);
}

export function reasoningParts(parts: readonly IRContentPart[]): IRReasoningPart[] {
  return parts.filter(isReasoningPart);
}

export function toolCallParts(parts: readonly IRContentPart[]): IRToolCallPart[] {
  return parts.filter(isToolCallPart);
}

export function toolResultParts(parts: readonly IRContentPart[]): IRToolResultPart[] {
  return parts.filter(isToolResultPart);
}

export function textOf(parts: readonly IRContentPart[]): string {
  return parts
    .filter(isTextPart)
    .map((part) => part.text)
    .join("");
}

export function reasoningOf(parts: readonly IRContentPart[]): string {
  return parts
    .filter(isReasoningPart)
    .map((part) => part.text)
    .join("");
}

export function resultText(parts: readonly IRResultContentPart[]): string {
  return parts
    .filter((part): part is IRTextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export interface DataUrl {
  mediaType: string;
  data: string;
  base64: boolean;
}

export function parseDataUrl(url: string): DataUrl | undefined {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
  if (match === null) return undefined;
  return {
    mediaType: match[1] ?? "application/octet-stream",
    data: match[3] ?? "",
    base64: match[2] !== undefined,
  };
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function guessImageMediaType(url: string): string {
  const withoutQuery = url.split(/[?#]/)[0] ?? url;
  const extension = withoutQuery.slice(withoutQuery.lastIndexOf(".") + 1).toLowerCase();
  return IMAGE_MEDIA_TYPES[extension] ?? "image/jpeg";
}
