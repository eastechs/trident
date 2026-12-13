import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { drizzle } from "drizzle-orm/pglite";
import { runMigrations } from "./db/migrations.js";
import * as schema from "./db/schema.js";
import { responseAbortSignal } from "./response-abort.js";
import type { Response } from "express";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, "../..");

// Execute the real main-process modules with OS boundaries replaced. No app,
// user settings, provider requests, keychain prompts, or timers are started.
function load(
  relative: string,
  mocks: Record<string, any> = {},
  globals: Record<string, any> = {},
): Record<string, any> {
  const filename = path.join(directory, relative);
  const module = { exports: {} };
  const nativeRequire = createRequire(filename);
  const output = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
  vm.runInNewContext(output, {
    module,
    exports: module.exports,
    require: (id: string) => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith(".")) {
        return load(
          path.join(path.dirname(relative), id.replace(/\.js$/, ".ts")),
          mocks,
          globals,
        );
      }
      return nativeRequire(id);
    },
    __dirname: path.join(root, "dist/main", path.dirname(relative)),
    Buffer,
    URL,
    console,
    process: { ...process, platform: "darwin", arch: "arm64" },
    ...globals,
  });
  return module.exports;
}

test("preload keeps authentication in IPC and detaches event subscriptions", async () => {
  const ipc = new EventEmitter() as EventEmitter & {
    invoke: (channel: string) => Promise<unknown>;
    send: () => void;
  };
  const calls: string[] = [];
  ipc.invoke = async (channel) => {
    calls.push(channel);
    return channel === "get-server-auth" ? "launch-token" : false;
  };
  ipc.send = () => {};
  let api: Record<string, any> = {};
  load("preload.ts", {
    electron: {
      ipcRenderer: ipc,
      contextBridge: {
        exposeInMainWorld: (name: string, value: Record<string, any>) => {
          assert.equal(name, "electronAPI");
          api = value;
        },
      },
    },
  });
  assert.equal(await api.getServerAuth(), "launch-token");
  assert.equal(await api.getUpdateReady(), false);
  assert.deepEqual(calls, ["get-server-auth", "get-update-ready"]);
  assert.equal(api.getApiKey, undefined);
  let received = "";
  const unsubscribe = api.onMenuAction((action: string) => {
    received = action;
  });
  ipc.emit("menu-action", {}, "save");
  assert.equal(received, "save");
  unsubscribe();
  ipc.emit("menu-action", {}, "delete");
  assert.equal(received, "save");
  assert.equal(ipc.listenerCount("menu-action"), 0);
});

test("local API rejects missing and incorrect authentication tokens", () => {
  const auth = load("auth.ts");
  const token = auth.getServerAuth();
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.notEqual(token, load("auth.ts").getServerAuth());
  for (const value of [undefined, "wrong-token", token]) {
    let status = 200;
    let passed = false;
    const response = {
      status: (code: number) => {
        status = code;
        return response;
      },
      json: () => {},
    };
    auth.requireServerAuth({ header: () => value }, response, () => {
      passed = true;
    });
    assert.equal(passed, value === token);
    assert.equal(status, value === token ? 200 : 401);
  }
});

test("credential persistence uses safeStorage and refuses unavailable encryption", async () => {
  const values = new Map<string, any>();
  let available = true;
  let decryptions = 0;
  const settings = load("settings.ts", {
    electron: {
      safeStorage: {
        isEncryptionAvailable: () => available,
        encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
        decryptString: (value: Buffer) => {
          decryptions++;
          return value.toString().slice(10);
        },
      },
    },
    "electron-store": {
      __esModule: true,
      default: class {
        constructor({ defaults }: { defaults: Record<string, any> }) {
          for (const [key, value] of Object.entries(defaults))
            values.set(key, structuredClone(value));
        }
        get(key: string) {
          return values.get(key);
        }
        set(key: string, value: unknown) {
          values.set(key, value);
        }
      },
    },
  });
  await settings.initSettings();
  settings.setApiKey("openai", "fixture-credential");
  assert.notEqual(values.get("apiKeys").openai, "fixture-credential");
  assert.equal(settings.getConfiguredProviders().openai, true);
  assert.equal(decryptions, 0);
  assert.equal(settings.getApiKey("openai"), "fixture-credential");
  available = false;
  assert.throws(
    () => settings.setApiKey("openai", "replacement"),
    /encryption is not available/,
  );
  assert.equal(settings.getApiKey("openai"), "fixture-credential");
});

test("theme settings persist valid choices and apply only after a successful save", async () => {
  const values = new Map<string, unknown>();
  const nativeTheme = { themeSource: "system" };
  let failSave = false;
  const mocks = {
    electron: { nativeTheme },
    "electron-store": {
      __esModule: true,
      default: class {
        constructor({ defaults }: { defaults: Record<string, unknown> }) {
          for (const [key, value] of Object.entries(defaults)) {
            if (!values.has(key)) values.set(key, structuredClone(value));
          }
        }
        get(key: string) {
          return values.get(key);
        }
        set(key: string, value: unknown) {
          if (failSave) throw new Error("Settings are read-only");
          values.set(key, value);
        }
      },
    },
  };
  const settings = load("settings.ts", mocks);
  await settings.initSettings();
  assert.equal(settings.getSetting("theme"), "system");

  const router = load("routes/settings.ts", {
    ...mocks,
    "../settings.js": settings,
    "../ai/provider-validation.js": {},
    "../ai/instructions.js": {},
  }).default;
  const request = (method: string, body?: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const response = {
        statusCode: 200,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(body: unknown) {
          resolve({ status: this.statusCode, body });
        },
      };
      router.handle(
        { method, url: "/theme", body },
        response,
        (error?: Error) => {
          reject(error ?? new Error("Theme route did not handle the request"));
        },
      );
    });

  for (const theme of ["dark", "light", "system"]) {
    assert.equal((await request("PUT", { theme })).status, 200);
    assert.equal(nativeTheme.themeSource, theme);
    assert.equal((await request("GET")).body.theme, theme);
    // A fresh settings instance must preserve the choice on the next launch.
    const restored = load("settings.ts", mocks);
    await restored.initSettings();
    assert.equal(restored.getSetting("theme"), theme);
  }
  for (const body of [
    undefined,
    {},
    { theme: "sepia" },
    { theme: null },
    { theme: 1 },
  ]) {
    assert.equal((await request("PUT", body)).status, 422);
    assert.equal(nativeTheme.themeSource, "system");
    assert.equal(settings.getSetting("theme"), "system");
  }
  failSave = true;
  await assert.rejects(request("PUT", { theme: "dark" }), /read-only/);
  assert.equal(nativeTheme.themeSource, "system");
  assert.equal(settings.getSetting("theme"), "system");
});

test("secondary windows use the built preload and keep external navigation out of the app", () => {
  const created: any[] = [];
  const external: string[] = [];
  class Window extends EventEmitter {
    options: any;
    url = "";
    focused = false;
    open: any;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: (handler: any) => {
        this.open = handler;
      },
    });
    constructor(options: any) {
      super();
      this.options = options;
      created.push(this);
    }
    loadURL(url: string) {
      this.url = url;
    }
    setMenu() {}
    isDestroyed() {
      return false;
    }
    focus() {
      this.focused = true;
    }
  }
  const windows = load("native/windows.ts", {
    electron: {
      app: { isPackaged: true, getVersion: () => "0.5.0" },
      BrowserWindow: Window,
      shell: {
        openExternal: async (url: string) => {
          external.push(url);
        },
      },
    },
  });
  windows.openDocumentationWindow();
  windows.openAboutWindow();
  windows.openDocumentationWindow();
  assert.equal(created.length, 2);
  assert.equal(created[0].focused, true);
  for (const win of created) {
    assert.equal(
      win.options.webPreferences.preload,
      path.join(root, "dist/main/preload.js"),
    );
    assert.equal(win.options.webPreferences.contextIsolation, true);
    assert.equal(win.options.webPreferences.nodeIntegration, false);
    assert.equal(new URL(win.url).origin, "http://127.0.0.1:19274");
    assert.equal(
      win.open({ url: "http://127.0.0.1:19274/legal/LICENSE.txt" }).action,
      "allow",
    );
    assert.equal(win.open({ url: "javascript:alert(1)" }).action, "deny");
  }
  assert.equal(
    created[0].open({ url: "http://localhost:5173/" }).action,
    "deny",
  );
  let prevented = false;
  created[0].webContents.emit(
    "will-navigate",
    {
      preventDefault: () => {
        prevented = true;
      },
    },
    "https://example.com",
  );
  assert.equal(prevented, true);
  assert.deepEqual(external, ["http://localhost:5173/", "https://example.com"]);
});

test("native icons resolve in development and in the packaged resources", () => {
  const app = { isPackaged: false };
  const icons = load(
    "native/app-icon.ts",
    { electron: { app } },
    {
      process: {
        resourcesPath: "/Applications/Trident.app/Contents/Resources",
      },
    },
  );
  assert.equal(
    icons.appIconPath(),
    path.join(root, "resources/images/app-icon.png"),
  );
  app.isPackaged = true;
  assert.equal(
    icons.appIconPath(),
    "/Applications/Trident.app/Contents/Resources/images/app-icon.png",
  );
});

test("macOS update metadata preserves source notes and excludes unsupported systems", () => {
  const configure = createRequire(import.meta.url)(
    "../../scripts/update-metadata.js",
  );
  const context = {
    electronPlatformName: "darwin",
    packager: {
      platformSpecificBuildOptions: {
        minimumSystemVersion: "13.0.0",
      } as Record<string, any>,
      config: { releaseInfo: { releaseNotesFile: "release/release-notes.md" } },
    },
  };
  configure(context);
  assert.deepEqual(context.packager.platformSpecificBuildOptions.releaseInfo, {
    releaseNotesFile: "release/release-notes.md",
    minimumSystemVersion: "22.0.0",
  });
  context.packager.platformSpecificBuildOptions.minimumSystemVersion = "14.0.0";
  assert.throws(() => configure(context), /Review the updater/);
  context.electronPlatformName = "win32";
  assert.doesNotThrow(() => configure(context));
});

test("updater stages downloads and only installs a completed update", async () => {
  const ipc = new Map<string, (...args: any[]) => any>();
  let installs = 0;
  let checks = 0;
  let interval = 0;
  const sent: string[] = [];
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => {
      checks++;
      return null;
    },
    quitAndInstall: () => {
      installs++;
    },
    autoDownload: false,
    autoInstallOnAppQuit: false,
  });
  const api = load(
    "native/updater.ts",
    {
      electron: {
        app: { isPackaged: true },
        dialog: { showMessageBox: async () => {} },
        ipcMain: {
          handle: (name: string, handler: (...args: any[]) => any) =>
            ipc.set(name, handler),
        },
      },
      "electron-updater": { autoUpdater: updater },
      "./windows.js": {
        getMainWindow: () => ({
          webContents: { send: (channel: string) => sent.push(channel) },
        }),
      },
    },
    {
      setInterval: (_callback: unknown, delay: number) => {
        interval = delay;
      },
    },
  );
  api.registerUpdaterIpc();
  ipc.get("install-update")!();
  assert.equal(installs, 0);
  api.initAutoUpdater();
  await Promise.resolve();
  assert.equal(checks, 1);
  assert.equal(interval, 4 * 60 * 60 * 1000);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  updater.emit("update-downloaded");
  assert.equal(ipc.get("get-update-ready")!(), true);
  assert.deepEqual(sent, ["update-ready"]);
  ipc.get("install-update")!();
  assert.equal(installs, 1);
});

test("DMG notarization refreshes shared update metadata before either artifact is uploaded", async () => {
  const calls: string[] = [];
  const notarize: any = load(
    "../../scripts/notarize-dmg.js",
    {
      "./update-metadata.js": () => {},
      "node:child_process": {
        execFileSync: (_command: string, args: string[]) =>
          calls.push(args.slice(0, 2).join(" ")),
      },
      "app-builder-lib/out/targets/blockmap/blockmap": {
        buildBlockMap: async () => {
          calls.push("rebuild blockmap");
          return { sha512: "stapled-digest", size: 123 };
        },
      },
    },
    {
      process: {
        platform: "darwin",
        env: {
          APPLE_ID: "fixture",
          APPLE_TEAM_ID: "fixture",
          APPLE_APP_SPECIFIC_PASSWORD: "fixture",
        },
      },
    },
  );
  const sharedInfo = { sha512: "unstapled-digest", size: 100 };
  const packager = { platform: { nodeName: "darwin" } };
  await notarize({
    file: "/tmp/Trident.dmg.blockmap",
    updateInfo: sharedInfo,
    packager,
  });
  assert.deepEqual(calls, [
    "notarytool submit",
    "stapler staple",
    "stapler validate",
    "rebuild blockmap",
  ]);
  assert.deepEqual(sharedInfo, { sha512: "stapled-digest", size: 123 });
  await notarize({
    file: "/tmp/Trident.dmg",
    updateInfo: sharedInfo,
    packager,
  });
  await notarize({ file: "/tmp/Trident.zip", packager });
  assert.equal(calls.length, 4);
});

test("release uploads share a precreated draft and refuse published versions", async () => {
  const { ensureDraftRelease } = createRequire(import.meta.url)(
    "../../scripts/release.js",
  );
  const calls: Array<{ endpoint: string; options?: any }> = [];
  const draft = { id: 42, tag_name: "v0.5.0", draft: true };
  let releases: Array<typeof draft> = [];
  const request = async (endpoint: string, options?: any) => {
    calls.push({ endpoint, options });
    if (!options) return releases;
    assert.equal(endpoint, "/releases");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), {
      tag_name: "v0.5.0",
      name: "Trident v0.5.0",
      draft: true,
    });
    releases = [draft];
    return draft;
  };
  assert.equal(await ensureDraftRelease("0.5.0", request), draft);
  assert.equal(await ensureDraftRelease("0.5.0", request), draft);
  assert.equal(
    calls.filter((call) => call.options?.method === "POST").length,
    1,
  );
  releases = [{ ...draft, draft: false }];
  await assert.rejects(
    ensureDraftRelease("0.5.0", request),
    /already published/,
  );
  assert.equal(
    calls.filter((call) => call.options?.method === "POST").length,
    1,
  );
  await assert.rejects(
    ensureDraftRelease("0.5.0", async () => {
      throw new Error("GitHub unavailable");
    }),
    /GitHub unavailable/,
  );
});

test("provider cancellation follows premature response closure only", () => {
  for (const writableEnded of [true, false]) {
    const response = Object.assign(new EventEmitter(), { writableEnded });
    const signal = responseAbortSignal(response as Response);
    assert.equal(signal.aborted, false);
    response.emit("close");
    assert.equal(signal.aborted, !writableEnded);
  }
});

test("workspace routes preserve project settings, document contents and image files", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "trident-contract-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const client = new PGlite({ extensions: { vector } });
  t.after(async () => {
    await client.close();
  });
  await runMigrations(client);
  const db = drizzle(client, { schema });
  const mocks = {
    os: { homedir: () => home },
    electron: {},
    "../database.js": { getDb: () => db },
    "../db/schema.js": schema,
    "../settings.js": { getSetting: () => false, getApiKey: () => "fixture" },
    "../ai/providers.js": {},
    "../ai/embeddings.js": {
      embedDocument: async () => {},
      embedImage: async () => {},
    },
    "@ai-sdk/openai": { createOpenAI: () => ({ image: () => ({}) }) },
    ai: {
      experimental_generateImage: async ({ prompt }: { prompt: string }) => ({
        image: { mediaType: "image/png", uint8Array: Buffer.from(prompt) },
      }),
    },
  };
  const routes = (name: string) =>
    load(`routes/${name}.ts`, mocks, { AbortController }).default;
  const projects = routes("projects");
  const documents = routes("documents");
  const images = routes("images");
  const params: { projectId?: string } = {};
  const request = (
    router: any,
    method: string,
    url: string,
    body?: unknown,
    expected = 200,
  ) =>
    new Promise<any>((resolve, reject) => {
      const response = Object.assign(new EventEmitter(), {
        statusCode: 200,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(data: unknown) {
          if (this.statusCode !== expected)
            reject(
              new Error(
                `${method} ${url} returned ${this.statusCode}: ${JSON.stringify(data)}`,
              ),
            );
          else resolve(data);
        },
      });
      router.handle(
        { method, url, body, params: { ...params } },
        response,
        (error?: Error) => reject(error ?? new Error("Unhandled route")),
      );
    });
  const project = await request(projects, "POST", "/", {
    name: "Original",
    default_agent: "gpt-5",
    embeddings_enabled: false,
  });
  const projectId = project.id;
  params.projectId = projectId;
  const doc = await request(documents, "POST", "/");
  const content = "\nExternal heading\n\n---\nBody";
  await request(documents, "PUT", `/${doc.id}/content`, { content });
  const dir = path.join(home, project.path, "documents/user");
  writeFileSync(path.join(dir, "Taken.md"), "outside edit");
  await request(documents, "PATCH", `/${doc.id}`, { name: "Taken" }, 409);
  assert.equal(
    readFileSync(path.join(dir, "Taken.md"), "utf8"),
    "outside edit",
  );
  const name = "Plan #1 $&";
  await request(documents, "PATCH", `/${doc.id}`, { name });
  const original = readFileSync(path.join(dir, name + ".md"), "utf8");
  assert.ok(original.includes(`name: "${name}"`));
  assert.ok(original.endsWith(content));
  const [conversation] = await db
    .insert(schema.conversations)
    .values({ projectId, effort: "high" })
    .returning();
  await db.insert(schema.messages).values({
    id: "test-user",
    conversationId: conversation.id,
    role: "user",
    parts: [],
    orderIndex: 0,
  });
  const detail = await request(projects, "GET", "/" + projectId);
  assert.equal(detail.conversations[0].effort, "high");
  assert.equal(detail.conversations[0].message_count, 1);
  const generate = (prompt: string, model = "gpt-image-2", expected = 200) =>
    request(
      images,
      "POST",
      "/generate",
      {
        prompt,
        name: "Sample",
        model,
        size: "1:1",
        quality: "high",
      },
      expected,
    );
  for (const retired of ["gpt-image-1-mini", "gpt-image-1", "gpt-image-1.5"]) {
    const result = await generate("retired", retired, 422);
    assert.match(result.error, /retired/);
  }
  const [first, second] = await Promise.all([
    generate("first"),
    generate("second"),
  ]);
  assert.notEqual(first.image_name, second.image_name);
  for (const item of [first, second]) {
    assert.equal(
      readFileSync(
        path.join(home, project.path, "images", item.image_name + ".png"),
        "utf8",
      ),
      item.prompt,
    );
  }
  const copy = await request(projects, "POST", `/${projectId}/duplicate`);
  assert.equal(copy.embeddings_enabled, false);
  assert.equal(copy.default_agent, "gpt-5");
  const copied = await request(projects, "GET", "/" + copy.id);
  const mirrored = readFileSync(
    path.join(home, copy.path, "documents/user", name + ".md"),
    "utf8",
  );
  assert.ok(mirrored.includes(copied.documents[0].id));
  assert.ok(!mirrored.includes(doc.id));
  assert.ok(mirrored.endsWith(content));
  const listing = await request(projects, "GET", "/");
  assert.equal(listing.projects.length, 2);
  for (const row of listing.projects) {
    assert.equal(row.document_count, 1);
    assert.equal(row.image_count, 2);
  }
  const sharedPath = project.path + "/images/" + first.image_name + ".png";
  const legacyImage = {
    projectId,
    name: first.image_name,
    path: sharedPath,
    createdBy: "fixture",
  };
  const [removed, renamed] = await db
    .insert(schema.images)
    .values([legacyImage, legacyImage])
    .returning();
  await request(images, "DELETE", "/" + removed.id);
  assert.equal(readFileSync(path.join(home, sharedPath), "utf8"), "first");
  await request(images, "PATCH", "/" + renamed.id, { name: "Separate" });
  assert.equal(readFileSync(path.join(home, sharedPath), "utf8"), "first");
  assert.equal(
    readFileSync(path.join(home, project.path, "images/Separate.png"), "utf8"),
    "first",
  );
  const { safePathInside } = load("safe-paths.ts", mocks);
  symlinkSync(path.join(home, "absent"), path.join(dir, "missing.md"));
  assert.throws(
    () =>
      safePathInside(project.path, project.path + "/documents/user/missing.md"),
    /link/,
  );
});

test("chat validates history ownership and restores only server-recorded attachments", async () => {
  const marker =
    '<attached_image id="12345678-1234-4123-8123-123456789012" name="Note">[image attached]</attached_image>';
  const document = `<attached_document id="doc" name="Draft">\n${marker}\n</attached_document>`;
  const user = {
    id: "user",
    role: "user",
    parts: [{ type: "text", text: "Use my draft" }],
  };
  const stored = {
    ...user,
    conversationId: "conversation",
    parts: [{ type: "text", text: document }, ...user.parts],
  };
  let imageLookups = 0;
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === schema.projects)
            return [{ id: "project", path: "Trident/Projects/Example" }];
          if (table === schema.conversations)
            return [{ id: "conversation", effort: "medium" }];
          if (table === schema.messages) return [stored];
          if (table === schema.images) imageLookups++;
          return [];
        },
      }),
    }),
  };
  const router = load(
    "routes/chat.ts",
    {
      "../database.js": { getDb: () => db },
      "../db/schema.js": schema,
      "../ai/model-registry.js": { recordModelAccessError: () => {} },
      "../ai/model-catalog.js": {
        resolveModelMetadata: () => ({ supportsImages: true }),
      },
      "../ai/providers.js": {
        isEffortLevel: () => true,
        resolveModelReference: () => ({ providerId: "gemini" }),
        resolveModel: () => ({}),
        supportsAnthropicCacheControl: () => false,
        getProviderOptions: () => ({}),
      },
      "../ai/tools/index.js": { createTools: () => ({}) },
      "../ai/instructions.js": { loadInstructions: () => "" },
      "../settings.js": {},
      "../native/notifications.js": {},
      ai: {
        convertToModelMessages: async (history: unknown) => history,
        stepCountIs: () => true,
        streamText: ({ messages }: any) => ({
          pipeUIMessageStreamToResponse: (response: any, options: any) => {
            options.messageMetadata({
              part: { type: "finish-step", usage: { totalTokens: 12 } },
            });
            const metadata = options.messageMetadata({
              part: {
                type: "finish",
                totalUsage: { inputTokens: 50, outputTokens: 10 },
              },
            });
            response.json({
              messages,
              metadata,
              history: options.originalMessages,
            });
          },
        }),
      },
    },
    { AbortController },
  ).default;
  const chat = (history: unknown[]) =>
    new Promise<any>((resolve, reject) => {
      const response = Object.assign(new EventEmitter(), {
        statusCode: 200,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(data: unknown) {
          resolve({ code: this.statusCode, data });
        },
      });
      router.handle(
        {
          method: "POST",
          url: "/",
          params: { projectId: "project" },
          body: {
            model_id: "gemini",
            conversation_id: "conversation",
            messages: structuredClone(history),
          },
        },
        response,
        reject,
      );
    });
  const continuation = await chat([user]);
  assert.equal(continuation.code, 200);
  assert.equal(continuation.data.messages[1].parts[0].text, document);
  assert.equal(continuation.data.metadata.contextTokens, 12);
  assert.equal(continuation.data.metadata.usage.prompt_tokens, 50);
  const next = { ...user, id: "next", parts: [{ type: "text", text: marker }] };
  const assistant = {
    role: "assistant",
    id: "reply",
    parts: [{ type: "text", text: "Done" }],
  };
  const followup = await chat([user, assistant, next]);
  assert.match(followup.data.messages[1].parts[0].text, /content omitted/);
  for (const stub of [
    [],
    [{ ...assistant, parts: [{ type: "step-start" }] }],
  ]) {
    const afterFailure = await chat([user, ...stub, next]);
    assert.equal(afterFailure.data.messages.length, 2); // system + latest prompt
    assert.equal(afterFailure.data.messages[1].id, next.id);
    assert.equal(afterFailure.data.history[0].parts[0].text, document);
  }
  assert.equal(imageLookups, 0);
  assert.equal((await chat([user, user])).code, 422);
  assert.equal((await chat([{ ...user, role: "assistant" }])).code, 409);
  stored.conversationId = "another";
  assert.equal((await chat([user])).code, 409);
});
