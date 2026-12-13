import { Router, type Request } from "express";
import { experimental_generateImage as generateImageFn } from "ai";
import { eq, ne, and, desc, sql } from "drizzle-orm";
import fs from "fs";
import path from "path";
import { shell } from "electron";
import { getDb } from "../database.js";
import { images, projects } from "../db/schema.js";
import { responseAbortSignal } from "../response-abort.js";
import { safePathInside, renameWouldOverwrite } from "../safe-paths.js";
import { getSetting, getApiKey } from "../settings.js";
import { embedImage } from "../ai/embeddings.js";

const router = Router({ mergeParams: true });

type ProjectRequest = Request<{ projectId: string }>;
type ImageRequest = Request<{ projectId: string; imageId: string }>;

// Previous versions could save multiple generations to the same file.
// Keep that file in place while another gallery entry still uses it.
async function sharesImageFile(image: typeof images.$inferSelect) {
  const others = await getDb()
    .select({ path: images.path })
    .from(images)
    .where(
      and(
        eq(images.projectId, image.projectId),
        ne(images.id, image.id),
        sql`lower(${images.path}) = lower(${image.path})`,
      ),
    );
  return others.some((other) => {
    if (other.path === image.path) return true;
    // Names differing only in case may refer to separate files on Linux.
    const original = safePathInside("Trident/Projects", image.path, false);
    const candidate = safePathInside("Trident/Projects", other.path, false);
    return (
      fs.existsSync(candidate) && !renameWouldOverwrite(original, candidate)
    );
  });
}

// OpenAI image models accept size in "WxH" and
// only support specific resolutions. Map common aspect ratios to those.
function sizeFromAspect(aspect: string): `${number}x${number}` {
  switch (aspect) {
    case "1:1":
      return "1024x1024";
    case "3:2":
      return "1536x1024";
    case "2:3":
      return "1024x1536";
    case "16:9":
      return "1536x1024";
    case "9:16":
      return "1024x1536";
    default:
      return "1024x1024";
  }
}

// ─── Generate ──────────────────────────────────────────────
//
// Runs an image generation with the exact options the user picked in the
// chat's image-config card. The card POSTs here directly so the parameters
// don't have to round-trip through the LLM as prose. The agent provides
// only the prompt and name; everything else (model, aspect ratio, quality)
// comes from the user's selection on the card.

router.post("/generate", async (req: ProjectRequest, res) => {
  const db = getDb();
  const abortSignal = responseAbortSignal(res);
  const { prompt, name, model, size, quality } = req.body ?? {};

  if (typeof prompt !== "string" || !prompt.trim()) {
    res.status(422).json({ error: "prompt is required" });
    return;
  }
  if (typeof name !== "string" || !name.trim()) {
    res.status(422).json({ error: "name is required" });
    return;
  }
  // Strip any path components from the name (defense against the user or
  // agent submitting a value like '../foo' that would write outside the
  // project's images directory). path.basename handles both POSIX and
  // Windows separators.
  const safeName = path.basename(name).replace(/^\.+/, "").trim();
  if (!safeName) {
    res.status(422).json({ error: "name must be a valid filename" });
    return;
  }
  if (typeof model !== "string" || !model) {
    res.status(422).json({ error: "model is required" });
    return;
  }
  if (/^gpt-image-1(?:-mini|\.5)?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
    res.status(422).json({
      error:
        "This model has been retired. Choose GPT Image 2 to generate a new image.",
    });
    return;
  }
  if (typeof size !== "string" || !size) {
    res.status(422).json({ error: "size is required" });
    return;
  }
  if (typeof quality !== "string" || !quality) {
    res.status(422).json({ error: "quality is required" });
    return;
  }

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, req.params.projectId));
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  try {
    const isGemini = model.startsWith("gemini-");
    let imageModel;

    if (isGemini) {
      const key = getApiKey("gemini");
      if (!key) {
        res.status(400).json({ error: "Gemini API key not configured" });
        return;
      }
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      const google = createGoogleGenerativeAI({ apiKey: key });
      imageModel = google.image(model);
    } else {
      const key = getApiKey("openai");
      if (!key) {
        res.status(400).json({ error: "OpenAI API key not configured" });
        return;
      }
      const { createOpenAI } = await import("@ai-sdk/openai");
      const openai = createOpenAI({ apiKey: key });
      imageModel = openai.image(model);
    }

    const genOptions: Record<string, unknown> = {
      model: imageModel,
      prompt,
      abortSignal,
    };
    if (isGemini) {
      // Gemini supports aspectRatio directly (e.g. '16:9', '3:2').
      genOptions.aspectRatio = size;
    } else {
      // OpenAI image models need WxH; map the ratio.
      genOptions.size = sizeFromAspect(size);
    }
    genOptions.providerOptions = isGemini
      ? {
          google: {
            imageConfig: {
              aspectRatio: size,
              imageSize: quality,
            },
          },
        }
      : { openai: { quality } };

    const result = await generateImageFn(
      genOptions as Parameters<typeof generateImageFn>[0],
    );
    abortSignal.throwIfAborted();
    const generated = result.image;
    const mime = generated.mediaType ?? "image/png";
    const extension =
      mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";

    // Generation can outlive a project rename or deletion. Resolve its
    // current directory and reserve a distinct file even for concurrent runs.
    const [current] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    if (!current) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    abortSignal.throwIfAborted();
    const dirPath = `${current.path}/images`;
    const reserved = await db
      .select({ path: images.path })
      .from(images)
      .where(eq(images.projectId, project.id));
    const occupied = new Set(reserved.map((row) => row.path.toLowerCase()));
    abortSignal.throwIfAborted();
    let imageName = safeName;
    let imagePath = `${dirPath}/${imageName}.${extension}`;
    for (let n = 2; ; n++) {
      if (!occupied.has(imagePath.toLowerCase())) {
        try {
          fs.writeFileSync(
            safePathInside(dirPath, imagePath),
            generated.uint8Array,
            { flag: "wx" },
          );
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      imageName = `${safeName} (${n})`;
      imagePath = `${dirPath}/${imageName}.${extension}`;
    }

    const [image] = await db
      .insert(images)
      .values({
        projectId: req.params.projectId,
        name: imageName,
        path: imagePath,
        mimeType: mime,
        createdBy: model,
        metadata: { prompt, size, quality, model },
      })
      .returning();

    void embedImage(image.id).catch((err) => {
      console.error(`[embeddings] Failed to embed image ${image.id}:`, err);
    });

    res.json({
      status: "success",
      image_id: image.id,
      image_name: image.name,
      mime_type: mime,
      prompt,
      // Echo the user's choices so the chat can hand them to the agent
      // via addToolOutput, giving the model concrete evidence that the
      // user has already configured and submitted the generation.
      model,
      size,
      quality,
      // Full row so the client can hydrate its local images list without
      // a follow-up GET — otherwise the metadata drawer in the auto-opened
      // preview tab renders empty until a reload refetches.
      image: {
        id: image.id,
        name: image.name,
        mime_type: image.mimeType,
        created_by: image.createdBy,
        metadata: image.metadata,
        created_at: image.createdAt,
      },
    });
  } catch (err) {
    if (abortSignal.aborted) {
      // Client closed the request mid-generation; nothing to send back.
      return;
    }
    console.error("Image generation failed:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Index ─────────────────────────────────────────────────

router.get("/", async (req: ProjectRequest, res) => {
  const db = getDb();
  const projectImages = await db
    .select({
      id: images.id,
      name: images.name,
      mimeType: images.mimeType,
      createdBy: images.createdBy,
      metadata: images.metadata,
      createdAt: images.createdAt,
    })
    .from(images)
    .where(eq(images.projectId, req.params.projectId))
    .orderBy(desc(images.createdAt));

  res.json(
    projectImages.map((i) => ({
      id: i.id,
      name: i.name,
      mime_type: i.mimeType,
      created_by: i.createdBy,
      metadata: i.metadata,
      created_at: i.createdAt,
    })),
  );
});

// ─── Show (serve image file) ───────────────────────────────

router.get("/:imageId", async (req: ImageRequest, res) => {
  const db = getDb();
  const [image] = await db
    .select()
    .from(images)
    .where(
      and(
        eq(images.id, req.params.imageId),
        eq(images.projectId, req.params.projectId),
      ),
    );

  if (!image) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  // Check every managed path component before serving the file.
  let fullPath: string;
  try {
    fullPath = safePathInside(path.dirname(image.path), image.path);
  } catch {
    res.status(404).json({ error: "File not found" });
    return;
  }
  if (!fs.existsSync(fullPath)) {
    res.status(404).json({ error: "File not found" });
    return;
  }

  res.type(image.mimeType).sendFile(fullPath);
});

// ─── Update (rename) ──────────────────────────────────────

router.patch("/:imageId", async (req: ImageRequest, res) => {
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

  const [image] = await db
    .select()
    .from(images)
    .where(
      and(
        eq(images.id, req.params.imageId),
        eq(images.projectId, req.params.projectId),
      ),
    );
  if (!image) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const ext = path.extname(image.path);
  const dir = path.dirname(image.path);
  const newImagePath = `${dir}/${safeName}${ext}`;

  // Reject when another image already occupies the target path. Without
  // this, fs.renameSync silently overwrites the existing file on POSIX and
  // both DB rows end up pointing to the same path.
  const conflict = await db
    .select({ id: images.id })
    .from(images)
    .where(
      and(
        eq(images.projectId, req.params.projectId),
        eq(sql`LOWER(${images.path})`, newImagePath.toLowerCase()),
      ),
    );
  if (conflict.some((row) => row.id !== image.id)) {
    res.status(409).json({
      error: `An image named '${safeName}' already exists.`,
    });
    return;
  }

  const shared = await sharesImageFile(image);
  const oldFullPath = safePathInside(dir, image.path);
  const newFullPath = safePathInside(dir, newImagePath);

  if (renameWouldOverwrite(oldFullPath, newFullPath)) {
    res
      .status(409)
      .json({ error: `An image named '${safeName}' already exists.` });
    return;
  }
  if (fs.existsSync(oldFullPath)) {
    if (shared)
      fs.copyFileSync(oldFullPath, newFullPath, fs.constants.COPYFILE_EXCL);
    else fs.renameSync(oldFullPath, newFullPath);
  }

  await db
    .update(images)
    .set({ name: safeName, path: newImagePath, updatedAt: new Date() })
    .where(eq(images.id, image.id));

  void embedImage(image.id).catch((err) => {
    console.error(`[embeddings] Failed to embed image ${image.id}:`, err);
  });

  res.json({ id: image.id, name: safeName });
});

// ─── Destroy ───────────────────────────────────────────────

router.delete("/:imageId", async (req: ImageRequest, res) => {
  const db = getDb();
  const [image] = await db
    .select()
    .from(images)
    .where(
      and(
        eq(images.id, req.params.imageId),
        eq(images.projectId, req.params.projectId),
      ),
    );
  if (!image) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  if (!(await sharesImageFile(image))) {
    const fullPath = safePathInside("Trident/Projects", image.path, false);
    if (fs.lstatSync(fullPath, { throwIfNoEntry: false })) {
      if (getSetting("useTrash")) await shell.trashItem(fullPath);
      else fs.unlinkSync(fullPath);
    }
  }

  await db.delete(images).where(eq(images.id, image.id));

  res.json({ success: true });
});

export default router;
