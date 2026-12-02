import { parseDocument } from "yaml";

// Editor-only splitting: even empty or invalid YAML must remain reachable.
// Do not use a parsed object to reconstruct the header.
const HEADER = /^---\r?\n((?:[\s\S]*?\r?\n)?)---(?:\r?\n|$)/;

export function splitEditorFrontmatter(text: string) {
  const match = HEADER.exec(text);
  return match
    ? { header: match[0], body: text.slice(match[0].length), yaml: match[1] }
    : { header: "", body: text, yaml: "" };
}

export function frontmatterError(header: string): string | null {
  const split = splitEditorFrontmatter(header);
  if (!split.header || split.body) {
    return "Front matter must start and end with --- on its own line.";
  }
  const document = parseDocument(split.yaml);
  return document.errors.length ? `Invalid YAML: ${document.errors[0].message}` : null;
}

export function recipientSaveMessage(recipients: unknown): string {
  if (!recipients || typeof recipients !== "object") return "Saved";
  const counts = recipients as Record<string, unknown>;
  const outcomes = ["invited", "granted", "revoked"].flatMap((key) => {
    const count = counts[key];
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0
      ? [`${key} ${count}`]
      : [];
  });
  return ["Saved", ...outcomes].join(" · ");
}
