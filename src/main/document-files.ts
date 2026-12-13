import fs from "fs";
import type { documents } from "./db/schema.js";

type Document = typeof documents.$inferSelect;

export function renameDocumentFile(doc: Document, from: string, to: string) {
  const moved = from !== to && fs.existsSync(from);
  if (moved) fs.renameSync(from, to);
  try {
    refreshDocumentFile(doc, to);
  } catch (error) {
    // The database still points at the original file if the refresh fails.
    if (moved) fs.renameSync(to, from);
    throw error;
  }
}

// JSON strings are valid YAML scalars even for names containing #, : or quotes.
export function buildFrontmatter(
  docId: string,
  name: string,
  createdBy: string,
  lastEditedBy: string,
): string {
  const now = new Date().toISOString();
  return `---\nuuid: ${JSON.stringify(docId)}\nname: ${JSON.stringify(name)}\ncreated_by: ${JSON.stringify(createdBy)}\nlast_edited_by: ${JSON.stringify(lastEditedBy)}\nupdated_at: ${JSON.stringify(now)}\n---\n`;
}

// Preserve edits made in other applications, including leading blank lines.
// Only replace Trident's own header. A missing mirror can be rebuilt from SQL.
export function refreshDocumentFile(doc: Document, fullPath: string) {
  let content = doc.content;
  try {
    content = fs
      .readFileSync(fullPath, "utf8")
      .replace(/^---\r?\nuuid: [^\n]*\n[\s\S]*?\n---\r?\n/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const author = doc.createdBy ?? "user";
  fs.writeFileSync(
    fullPath,
    buildFrontmatter(doc.id, doc.name, author, doc.lastEditedBy ?? author) +
      content,
  );
}
