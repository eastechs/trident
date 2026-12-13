import { Router, type Request } from "express";
import { eq, and, sql } from "drizzle-orm";
import fs from "fs";
import path from "path";
import { shell } from "electron";
import { getDb } from "../database.js";
import { documents } from "../db/schema.js";
import { buildFrontmatter, renameDocumentFile } from "../document-files.js";
import { safePathInside, renameWouldOverwrite } from "../safe-paths.js";
import { getSetting } from "../settings.js";
import { embedDocument } from "../ai/embeddings.js";

const router = Router({ mergeParams: true });

type ProjectRequest = Request<{ projectId: string }>;
type DocRequest = Request<{ projectId: string; docId: string }>;

// ─── Store (create new untitled document) ──────────────────

router.post("/", async (req: ProjectRequest, res) => {
  const db = getDb();
  const { projectId } = req.params;

  // Look up the project path
  const { projects } = await import("../db/schema.js");
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const userDir = safePathInside(
    `${project.path}/documents`,
    `${project.path}/documents/user`,
  );
  fs.mkdirSync(userDir, { recursive: true });

  // Check both the library and disk inside the serialized PGlite transaction.
  // A missing mirror must not leave two documents sharing one filename.
  const document = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ name: documents.name })
      .from(documents)
      .where(
        and(
          eq(documents.projectId, projectId),
          eq(documents.directory, "user"),
        ),
      );
    const existing = new Set(
      [...fs.readdirSync(userDir), ...rows.map((row) => `${row.name}.md`)].map(
        (name) => name.toLowerCase(),
      ),
    );
    let number = 1;
    while (existing.has(`untitled ${number}.md`)) number++;
    const filename = `Untitled ${number}`;
    const docPath = `${project.path}/documents/user/${filename}.md`;
    const [doc] = await tx
      .insert(documents)
      .values({
        projectId,
        name: filename,
        path: docPath,
        directory: "user",
        content: "",
        createdBy: "user",
      })
      .returning();
    fs.writeFileSync(
      path.join(userDir, `${filename}.md`),
      buildFrontmatter(doc.id, doc.name, "user", "user"),
      { flag: "wx" },
    );
    return doc;
  });

  res.json({ id: document.id, filename: document.name });
});

// ─── Show (get document metadata + content) ────────────────

router.get("/:docId", async (req: DocRequest, res) => {
  const db = getDb();
  const [document] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, req.params.docId),
        eq(documents.projectId, req.params.projectId),
      ),
    );

  if (!document) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  res.json({
    id: document.id,
    name: document.name,
    content: document.content,
    created_by: document.createdBy,
    last_edited_by: document.lastEditedBy,
  });
});

// ─── Update (rename) ──────────────────────────────────────

router.patch("/:docId", async (req: DocRequest, res) => {
  const db = getDb();
  const { name } = req.body;
  if (typeof name !== "string" || !name) {
    res.status(422).json({ error: "Name is required" });
    return;
  }

  const safeName = path.basename(name).replace(/^\.+/, "").trim();
  if (!safeName) {
    res.status(422).json({ error: "name must be a valid filename" });
    return;
  }

  const [document] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, req.params.docId),
        eq(documents.projectId, req.params.projectId),
      ),
    );
  if (!document) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const { projects } = await import("../db/schema.js");
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, req.params.projectId));
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const newDocPath = `${project.path}/documents/${document.directory}/${safeName}.md`;

  // Reject when another document already occupies the target path. Without
  // this, fs.renameSync silently overwrites the existing file on POSIX and
  // both DB rows end up pointing to the same path, mixing content between
  // documents on subsequent edits.
  const conflict = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.projectId, req.params.projectId),
        eq(sql`LOWER(${documents.path})`, newDocPath.toLowerCase()),
      ),
    );
  if (conflict.length > 0 && conflict[0].id !== document.id) {
    res.status(409).json({
      error: `A document named '${safeName}' already exists.`,
    });
    return;
  }

  const oldFullPath = safePathInside(
    `${project.path}/documents`,
    document.path,
  );
  const newFullPath = safePathInside(`${project.path}/documents`, newDocPath);

  if (renameWouldOverwrite(oldFullPath, newFullPath)) {
    res
      .status(409)
      .json({ error: `A document named '${safeName}' already exists.` });
    return;
  }
  renameDocumentFile({ ...document, name: safeName }, oldFullPath, newFullPath);

  // Update database
  await db
    .update(documents)
    .set({ name: safeName, path: newDocPath, updatedAt: new Date() })
    .where(eq(documents.id, document.id));

  res.json({ id: document.id, name: safeName });
});

// ─── Update content ────────────────────────────────────────

router.put("/:docId/content", async (req: DocRequest, res) => {
  const db = getDb();
  const { content } = req.body;
  if (typeof content !== "string") {
    res.status(422).json({ error: "Content is required" });
    return;
  }

  const [document] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, req.params.docId),
        eq(documents.projectId, req.params.projectId),
      ),
    );
  if (!document) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const { projects } = await import("../db/schema.js");
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, req.params.projectId));
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const fullPath = safePathInside(`${project.path}/documents`, document.path);
  const frontMatter = buildFrontmatter(
    document.id,
    document.name,
    document.createdBy ?? "user",
    "user",
  );
  await db.transaction(async (tx) => {
    await tx
      .update(documents)
      .set({ content, lastEditedBy: "user", updatedAt: new Date() })
      .where(eq(documents.id, document.id));
    fs.writeFileSync(fullPath, frontMatter + content);
  });

  res.json({ success: true });

  // Re-embed in the background. The function is a no-op when embeddings are
  // disabled for the project or no OpenAI key is configured.
  void embedDocument(document.id).catch((err) => {
    console.error(`[embeddings] Failed to embed doc ${document.id}:`, err);
  });
});

// ─── Destroy ───────────────────────────────────────────────

router.delete("/:docId", async (req: DocRequest, res) => {
  const db = getDb();
  const [document] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, req.params.docId),
        eq(documents.projectId, req.params.projectId),
      ),
    );
  if (!document) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const fullPath = safePathInside("Trident/Projects", document.path, false);
  if (fs.lstatSync(fullPath, { throwIfNoEntry: false })) {
    if (getSetting("useTrash")) await shell.trashItem(fullPath);
    else fs.unlinkSync(fullPath);
  }

  await db.delete(documents).where(eq(documents.id, document.id));

  res.json({ success: true });
});

export default router;
