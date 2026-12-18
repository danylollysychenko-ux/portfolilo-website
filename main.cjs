const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, shell } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "ects",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      codeCache: true,
    },
  },
]);

const dataDirectory = () => path.join(app.getPath("userData"), "portfolio");
const portfolioPath = () => path.join(dataDirectory(), "portfolio.json");
const uploadsPath = () => path.join(dataDirectory(), "files");
const userSettingsPath = () => path.join(app.getPath("userData"), "settings.json");
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const PDF_MARGIN_INCHES = 0.75;
const previewWindowsByOwner = new Map();
const mainWindows = new Set();
const closePending = new WeakSet();
const closeApproved = new WeakSet();
let isQuitting = false;
let pdfjsPromise;

async function findPrintedSectionPages(pdf, markers) {
  pdfjsPromise ||= import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfjs = await pdfjsPromise;
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: true,
    isEvalSupported: false,
  }).promise;
  const pageBySection = {};
  const pendingMarkers = new Map(
    Object.entries(markers).map(([section, marker]) => [
      section,
      marker.replace(/\s+/g, "").toUpperCase(),
    ]),
  );
  try {
    for (let pageNumber = 1; pageNumber <= document.numPages && pendingMarkers.size; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => item.str || "")
        .join("")
        .replace(/\s+/g, "")
        .toUpperCase();
      for (const [section, marker] of pendingMarkers) {
        if (!pageText.includes(marker)) continue;
        pageBySection[section] = pageNumber;
        pendingMarkers.delete(section);
      }
    }
  } finally {
    await document.destroy();
  }
  return pageBySection;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const filename = Buffer.from(name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const packed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + filename.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(filename.length, 26);
    filename.copy(local, 30);
    locals.push(local, packed);
    const header = Buffer.alloc(46 + filename.length);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(packed.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(filename.length, 28);
    header.writeUInt32LE(offset, 42);
    filename.copy(header, 46);
    central.push(header);
    offset += local.length + packed.length;
  }
  const centralData = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralData.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralData, end]);
}

function unzip(buffer) {
  if (buffer.length > MAX_ARCHIVE_BYTES)
    throw new Error("Archive is too large.");
  const entries = new Map();
  let end = -1;
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 65557);
    i--
  ) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("This is not a valid portfolio ZIP archive.");
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50)
      throw new Error("The portfolio archive is damaged.");
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    if (
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").includes("..")
    )
      throw new Error("The archive contains an unsafe file path.");
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50)
      throw new Error("The portfolio archive is damaged.");
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localName + localExtra;
    const packed = buffer.subarray(start, start + compressedSize);
    const data =
      method === 8 ? zlib.inflateRawSync(packed) : method === 0 ? packed : null;
    if (!data)
      throw new Error("The archive uses an unsupported compression method.");
    if (data.length > MAX_ARCHIVE_BYTES)
      throw new Error("An archive file is too large.");
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function walkFileReferences(value, callback, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  // Empty fileRef fields are used by the editor to represent a removed or
  // not-yet-uploaded attachment. They are metadata, not stored files, and must
  // not be included in archive export/import reference processing.
  if (typeof value.fileRef === "string" && value.fileRef.trim()) callback(value);
  for (const child of Object.values(value))
    walkFileReferences(child, callback, seen);
}

function safeFileId(value) {
  return typeof value === "string" && /^[a-f0-9-]{20,80}$/i.test(value);
}

function slugifyAssetName(value, fallback = "attachment") {
  const extension = path.extname(String(value || "")).toLowerCase();
  const stem = path
    .basename(String(value || ""), extension)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${stem || fallback}${extension}`;
}

function attachmentFileRef(value) {
  return value?.file?.fileRef || value?.fileRef || "";
}

function assetNamesByReference(portfolio) {
  const names = new Map();
  const add = (reference, name) => {
    if (reference && name && !names.has(reference)) names.set(reference, name);
  };
  const profile = portfolio.student?.profileImage?.file || portfolio.student?.profileImage;
  add(profile?.fileRef, `profile-image${path.extname(profile?.fileName || "")}`);
  for (const [key, record] of Object.entries(portfolio.hiringDocuments || {})) {
    const label = key.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
    add(attachmentFileRef(record), `${slugifyAssetName(label)}${path.extname(record?.file?.fileName || record?.fileName || "")}`);
    for (const attachment of record?.attachments || [])
      add(attachment.fileRef, `resume-attachment${path.extname(attachment.fileName || "")}`);
  }
  for (const sample of portfolio.workSamples || []) {
    add(attachmentFileRef(sample), `work-sample-${slugifyAssetName(sample.title || "project")}`);
    for (const [index, image] of (sample.images || []).entries())
      add(image?.fileRef, `work-sample-${slugifyAssetName(sample.title || "project")}-${index + 1}${path.extname(image?.fileName || "")}`);
  }
  for (const record of portfolio.credentials || [])
    add(attachmentFileRef(record), `credential-${slugifyAssetName(record.name || "certificate")}`);
  for (const record of portfolio.careerSafe?.entries || [])
    add(attachmentFileRef(record.certificate), `careersafe-${slugifyAssetName(record.selectedOption || "certificate")}`);
  for (const [key, record] of Object.entries(portfolio.supportingAcademics?.documents || {}))
    add(attachmentFileRef(record), `academic-${slugifyAssetName(record.title || key)}`);
  for (const [index, record] of (portfolio.recommendations || []).entries())
    add(attachmentFileRef(record), `recommendation-${index + 1}${path.extname(record?.file?.fileName || record?.fileName || "")}`);
  return names;
}

async function writePortfolio(portfolio) {
  await fs.mkdir(uploadsPath(), { recursive: true });
  const temp = `${portfolioPath()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(portfolio), "utf8");
  await fs.rename(temp, portfolioPath());
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    fullscreen: false,
    minWidth: 900,
    minHeight: 650,
    icon: path.join(__dirname, "assets", "app-icon.ico"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });
  mainWindows.add(window);
  window.on("close", (event) => {
    if (closeApproved.has(window)) {
      closeApproved.delete(window);
      return;
    }
    if (window.webContents.isDestroyed() || window.webContents.isLoadingMainFrame()) {
      closeApproved.add(window);
      return;
    }
    event.preventDefault();
    if (closePending.has(window)) return;
    closePending.add(window);
    window.webContents.send("portfolio:close-requested");
  });
  window.on("closed", () => mainWindows.delete(window));
  window.webContents.on("console-message", (details) => {
    if (details.level !== "debug") console.error("[Renderer]", details.message);
  });
  window.webContents.on("render-process-gone", (_, details) => {
    console.error("[Renderer] Render process gone:", details.reason);
  });
  const syncFullscreenState = (enabled = window.isFullScreen()) => {
    if (!window.webContents.isDestroyed())
      window.webContents.send("window:fullscreen-changed", Boolean(enabled));
  };
  window.on("enter-full-screen", () => syncFullscreenState(true));
  window.on("leave-full-screen", () => syncFullscreenState(false));
  window.webContents.on("did-finish-load", () => syncFullscreenState());
  window.loadFile(path.join(__dirname, "index 1.html"));
}

app.whenReady().then(() => {
  const sendDocumentCommand = (command) => {
    const window = BrowserWindow.getFocusedWindow() || [...mainWindows][0];
    if (!window || window.isDestroyed()) return;
    window.webContents.send("portfolio:document-command", command);
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "File",
      submenu: [
        { label: "New Portfolio", accelerator: "CmdOrCtrl+N", click: () => sendDocumentCommand("new") },
        { label: "Open Portfolio...", accelerator: "CmdOrCtrl+O", click: () => sendDocumentCommand("open") },
        { label: "Save", accelerator: "CmdOrCtrl+S", click: () => sendDocumentCommand("save") },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
  ]));
  protocol.handle("ects", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== "app")
        return new Response("Not found", { status: 404 });
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const target = path.resolve(__dirname, relative);
      if (target !== __dirname && !target.startsWith(__dirname + path.sep))
        return new Response("Forbidden", { status: 403 });
      const data = await fs.readFile(target);
      const ext = path.extname(target).toLowerCase();
      const types = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json",
        ".wasm": "application/wasm",
        ".bcmap": "application/octet-stream",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
        ".otf": "font/otf",
      };
      return new Response(data, {
        headers: { "Content-Type": types[ext] || "application/octet-stream" },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
  ipcMain.handle("portfolio:load-current", async () => {
    try {
      return JSON.parse(await fs.readFile(portfolioPath(), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error("The saved portfolio could not be read.");
    }
  });
  ipcMain.handle("profile:load", async () => {
    try {
      const saved = JSON.parse(await fs.readFile(userSettingsPath(), "utf8"));
      const student = saved?.student || {};
      const program = saved?.program || {};
      return {
        student: {
          displayName: typeof student.displayName === "string" ? student.displayName : "",
          graduationYear: String(student.graduationYear || ""),
        },
        program: { id: typeof program.id === "string" ? program.id : "" },
      };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error("The saved student profile could not be read.");
    }
  });
  ipcMain.handle("profile:save", async (_, profile) => {
    const student = profile?.student || {};
    const program = profile?.program || {};
    const payload = {
      student: {
        displayName: String(student.displayName || "").trim(),
        graduationYear: String(student.graduationYear || ""),
      },
      program: { id: String(program.id || "") },
    };
    await fs.mkdir(app.getPath("userData"), { recursive: true });
    await fs.writeFile(userSettingsPath(), JSON.stringify(payload, null, 2), "utf8");
    return true;
  });
  ipcMain.handle("portfolio:confirm-unsaved", async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      title: "Save changes?",
      message: "This portfolio has unsaved changes.",
      detail: "Save a copy before continuing?",
      buttons: ["Save", "Don't Save", "Cancel"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    return ["save", "discard", "cancel"][response] || "cancel";
  });
  ipcMain.on("portfolio:resolve-close", (event, allow) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    closePending.delete(window);
    if (!allow) {
      if (isQuitting) isQuitting = false;
      return;
    }
    closeApproved.add(window);
    window.close();
  });
  ipcMain.handle("window:set-fullscreen", (event, enabled) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return false;
    window.setFullScreen(Boolean(enabled));
    return Boolean(enabled);
  });
  ipcMain.handle("window:is-fullscreen", (event) =>
    BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false,
  );
  ipcMain.handle("portfolio:save-current", async (_, portfolio) =>
    writePortfolio(portfolio),
  );
  ipcMain.handle(
    "portfolio:save-file",
    async (_, { fileName, fileType, bytes, previousRef }) => {
      const fileId = require("node:crypto").randomUUID();
      const ext = path
        .extname(String(fileName || ""))
        .slice(0, 16)
        .replace(/[^.a-z0-9]/gi, "");
      await fs.mkdir(uploadsPath(), { recursive: true });
      await fs.writeFile(
        path.join(uploadsPath(), `${fileId}${ext}`),
        Buffer.from(bytes),
      );
      if (safeFileId(previousRef)) {
        for (const name of await fs.readdir(uploadsPath()))
          if (name.startsWith(previousRef + "."))
            await fs.unlink(path.join(uploadsPath(), name));
      }
      return {
        fileRef: fileId,
        fileName: String(fileName || "Uploaded file"),
        fileType: String(fileType || ""),
        uploadedAt: new Date().toISOString(),
      };
    },
  );
  ipcMain.handle("portfolio:read-file", async (_, fileRef) => {
    if (!safeFileId(fileRef))
      throw new Error("This attachment reference is invalid.");
    const name = (await fs.readdir(uploadsPath())).find((candidate) =>
      candidate.startsWith(`${fileRef}.`),
    );
    if (!name)
      throw new Error("This attachment is missing from the app data folder.");
    return {
      base64: (await fs.readFile(path.join(uploadsPath(), name))).toString(
        "base64",
      ),
    };
  });
  ipcMain.handle("portfolio:remove-file", async (_, fileRef) => {
    if (!safeFileId(fileRef)) return;
    for (const name of await fs.readdir(uploadsPath()).catch(() => []))
      if (name.startsWith(fileRef + "."))
        await fs.unlink(path.join(uploadsPath(), name));
  });
  ipcMain.handle("portfolio:clear-current", async () =>
    fs.rm(dataDirectory(), { recursive: true, force: true }),
  );
  ipcMain.handle("portfolio:preview", async (event, portfolio, contents) => {
    const student = portfolio.student || {};
    const studentName = [student.firstName, student.lastName]
      .filter(Boolean)
      .join(" ")
      .trim() || student.displayName || "Student";
    const previewData = structuredClone(portfolio);
    previewData.tableOfContents = Array.isArray(contents) ? contents : [];
    const previewWindow = new BrowserWindow({
      width: 1000,
      height: 850,
      minWidth: 680,
      minHeight: 600,
      title: `${studentName} - Portfolio Preview`,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, "preload.cjs"),
      },
    });
    const ownerId = event.sender.id;
    if (!previewWindowsByOwner.has(ownerId)) previewWindowsByOwner.set(ownerId, new Set());
    const ownedPreviews = previewWindowsByOwner.get(ownerId);
    ownedPreviews.add(previewWindow);
    previewWindow.on("closed", () => {
      ownedPreviews.delete(previewWindow);
      if (!ownedPreviews.size) previewWindowsByOwner.delete(ownerId);
    });
    previewWindow.on("page-title-updated", (event) => event.preventDefault());
    await previewWindow.loadFile(path.join(__dirname, "preview.html"));
    await previewWindow.webContents.executeJavaScript(`(async () => {
      window.__ABOUT_ME_DATA__ = ${JSON.stringify(previewData)};
      window.dispatchEvent(new Event('about-me-data-ready'));
      await window.__PREVIEW_READY__;
    })()`);
    return true;
  });
  ipcMain.on("portfolio:update-profile-position", (event, position = {}) => {
    const x = Math.max(0, Math.min(100, Number(position.x ?? 50)));
    const y = Math.max(0, Math.min(100, Number(position.y ?? 50)));
    for (const previewWindow of previewWindowsByOwner.get(event.sender.id) || []) {
      if (!previewWindow.isDestroyed())
        previewWindow.webContents.send("portfolio:profile-position", { x, y });
    }
  });
  ipcMain.on("portfolio:update-profile-image", (event, profile) => {
    const nextProfile = profile && safeFileId(profile.fileRef)
      ? {
          fileRef: profile.fileRef,
          fileName: String(profile.fileName || ""),
          fileType: String(profile.fileType || "image/jpeg"),
        }
      : null;
    for (const previewWindow of previewWindowsByOwner.get(event.sender.id) || []) {
      if (!previewWindow.isDestroyed())
        previewWindow.webContents.send("portfolio:profile-image", nextProfile);
    }
  });
  ipcMain.handle("portfolio:print-preview", async (event) => {
    const contents = event.sender;
    if (contents.isDestroyed()) throw new Error("The preview window is closed.");
    await contents.executeJavaScript(`Promise.all([
      document.fonts?.ready || Promise.resolve(),
      ...Array.from(document.images, (image) => image.decode().catch(() => {})),
    ])`);
    const printOptions = {
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<div></div>",
      footerTemplate: `<div style="width:100%;margin:0 .8in;color:#657482;font:8px Arial,sans-serif;text-align:right;"><span class="pageNumber"></span></div>`,
      pageSize: "Letter",
      margins: { top: 0.2, right: 0, bottom: 0.2, left: 0 },
    };
    let sectionPages = {};
    const markers = await contents.executeJavaScript(
      "window.preparePrintPageMarkers?.() || {}",
    );
    const draftPdf = await contents.printToPDF(printOptions);
    try {
      sectionPages = await findPrintedSectionPages(draftPdf, markers);
    } catch (error) {
      console.warn("Could not read printed page positions; using preview estimates.", error);
    }
    try {
      if (Object.keys(sectionPages).length)
        await contents.executeJavaScript(
          `window.applyPrintedPageNumbers?.(${JSON.stringify(sectionPages)})`,
        );
      else await contents.executeJavaScript("window.removePrintPageMarkers?.()");
    } catch {
      await contents.executeJavaScript("window.removePrintPageMarkers?.()");
    }
    const pdf = await contents.printToPDF(printOptions);
    const previewName = contents
      .getTitle()
      .replace(/\s*\|\s*About Me$/i, "")
      .replace(/[<>:"/\\|?*]/g, "-")
      .trim() || "Portfolio";
    const pdfPath = path.join(
      app.getPath("temp"),
      `${previewName}-Print-Preview-${require("node:crypto").randomUUID()}.pdf`,
    );
    await fs.writeFile(pdfPath, pdf);
    const openError = await shell.openPath(pdfPath);
    if (openError) {
      await fs.rm(pdfPath, { force: true }).catch(() => {});
      throw new Error(`The PDF was created, but could not be opened: ${openError}`);
    }
    return true;
  });
  ipcMain.handle(
    "portfolio:export-pdf",
    async (_, portfolio, suggestedName) => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: "Save ECTS portfolio PDF",
        defaultPath: `${suggestedName || "ects-career-portfolio"}.pdf`,
        filters: [{ name: "PDF document", extensions: ["pdf"] }],
      });
      if (canceled || !filePath) return false;

      const references = new Map();
      walkFileReferences(portfolio, (record) => {
        if (record.fileRef && !references.has(record.fileRef)) {
          references.set(record.fileRef, {
            fileName: record.fileName || "Attached document",
            fileType: record.fileType || "application/octet-stream",
          });
        }
      });
      const storedNames = await fs.readdir(uploadsPath()).catch(() => []);
      const attachments = {};
      for (const [fileRef, metadata] of references) {
        const storedName = storedNames.find((candidate) =>
          candidate.startsWith(`${fileRef}.`),
        );
        if (!storedName) {
          throw new Error(
            `The attachment “${fileRef}” is missing from this computer.`,
          );
        }
        const bytes = await fs.readFile(path.join(uploadsPath(), storedName));
        attachments[fileRef] = {
          ...metadata,
          base64: bytes.toString("base64"),
        };
      }

      const exportWindow = new BrowserWindow({
        show: false,
        width: 900,
        height: 1200,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      try {
        await exportWindow.loadFile(path.join(__dirname, "export.html"));
        await exportWindow.webContents.executeJavaScript(`
        window.__EXPORT_DATA__ = ${JSON.stringify({
          portfolio,
          attachments,
        })};
        window.dispatchEvent(new Event('export-data-ready'));
      `);
        await exportWindow.webContents.executeJavaScript(
          `new Promise((resolve, reject) => {
            const started = Date.now();
            const check = () => {
              if (window.__EXPORT_READY__ === true) resolve();
              else if (Date.now() - started > 60000) reject(new Error('Export renderer did not become ready.'));
              else setTimeout(check, 50);
            };
            check();
          })`,
        );
        const data = await exportWindow.webContents.printToPDF({
          printBackground: true,
          displayHeaderFooter: false,
          pageSize: "Letter",
          margins: {
            top: 0.75,
            right: 0.75,
            bottom: 0.75,
            left: 0.75,
          },
          preferCSSPageSize: true,
        });
        await fs.writeFile(filePath, Buffer.from(data));
        return true;
      } finally {
        exportWindow.destroy();
      }
    },
  );
  ipcMain.handle(
    "portfolio:export-archive",
    async (_, portfolio, suggestedName) => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: "Save ECTS portfolio",
        defaultPath: `${suggestedName || "ects-career-portfolio"}.ects-portfolio`,
        filters: [{ name: "ECTS Portfolio", extensions: ["ects-portfolio"] }],
      });
      if (canceled || !filePath) return false;
      const payload = JSON.parse(JSON.stringify(portfolio));
      payload.schemaVersion = payload.schemaVersion || 1;
      const originalRelationships = new Map();
      walkFileReferences(payload, (record) => {
        if (!originalRelationships.has(record.fileRef))
          originalRelationships.set(record.fileRef, {
            fileRef: record.fileRef,
            fileName: record.fileName || "",
            fileType: record.fileType || "",
          });
      });
      const storedNames = await fs.readdir(uploadsPath()).catch(() => []);
      const filesByHash = new Map();
      const referenceMap = new Map();
      const preferredNames = assetNamesByReference(payload);
      const usedAssetPaths = new Set();
      for (const reference of originalRelationships.keys()) {
        const name = storedNames.find((candidate) =>
          candidate.startsWith(`${reference}.`),
        );
        if (!name)
          throw new Error(
            `The attachment “${reference}” is missing from this computer.`,
          );
        const data = await fs.readFile(path.join(uploadsPath(), name));
        const digest = crypto.createHash("sha256").update(data).digest("hex");
        if (!filesByHash.has(digest)) {
          const originalName = originalRelationships.get(reference)?.fileName || name;
          const extension = path.extname(name) || path.extname(originalName);
          const preferredName = preferredNames.get(reference) || originalName;
          const slugged = slugifyAssetName(preferredName);
          const assetName = path.extname(slugged) ? slugged : `${slugged}${extension}`;
          const fileType = originalRelationships.get(reference)?.fileType || "";
          const folder = fileType.startsWith("image/") || [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(extension.toLowerCase())
            ? "images"
            : (payload.workSamples || []).some((sample) => attachmentFileRef(sample) === reference)
              ? "projects"
              : "documents";
          let archivePath = `${folder}/${assetName}`;
          if (usedAssetPaths.has(archivePath)) {
            const extension = path.extname(assetName);
            const stem = path.basename(assetName, extension);
            archivePath = `${folder}/${stem}-${reference.slice(0, 8)}${extension}`;
          }
          usedAssetPaths.add(archivePath);
          filesByHash.set(digest, [archivePath, data, reference]);
        }
        referenceMap.set(reference, filesByHash.get(digest)[2]);
      }
      const assetPaths = new Map(
        [...filesByHash.values()].map(([name, , reference]) => [reference, name]),
      );
      const assetSizes = new Map(
        [...filesByHash.values()].map(([, data, reference]) => [reference, data.length]),
      );
      walkFileReferences(payload, (record) => {
        record.fileRef = referenceMap.get(record.fileRef) || record.fileRef;
      });
      const files = [...filesByHash.values()].map(([name, data]) => [name, data]);
      const relationships = [];
      const relationshipRefs = new Set();
      walkFileReferences(payload, (record) => {
        if (relationshipRefs.has(record.fileRef)) return;
        relationshipRefs.add(record.fileRef);
        const oldReference = [...referenceMap].find(([, canonical]) => canonical === record.fileRef)?.[0];
        const original = originalRelationships.get(oldReference || record.fileRef) || {};
        relationships.push({
          fileRef: record.fileRef,
          fileName: original.fileName || record.fileName || "",
          fileType: original.fileType || record.fileType || "",
          path: assetPaths.get(record.fileRef) || "",
        });
      });
      const previousAssets = new Map(
        (Array.isArray(payload.assets) ? payload.assets : []).map((asset) => [asset.fileRef || asset.id, asset]),
      );
      payload.assets = relationships.map((relationship) => {
        const previous = previousAssets.get(relationship.fileRef) || {};
        return {
          ...previous,
          id: relationship.fileRef,
          fileRef: relationship.fileRef,
          path: relationship.path,
          fileName: relationship.fileName,
          mediaType: relationship.fileType,
          description: previous.description || "",
          tags: Array.isArray(previous.tags) ? previous.tags : [],
          sizeBytes: assetSizes.get(relationship.fileRef) || previous.sizeBytes || 0,
        };
      });
      const manifest = {
        format: "ects-portfolio",
        version: 1,
        portfolioFile: "portfolio.json",
        files: files.map(([name]) => name),
        relationships,
      };
      const archive = makeZip([
        ["portfolio.json", Buffer.from(JSON.stringify(payload, null, 2))],
        ["manifest.json", Buffer.from(JSON.stringify(manifest, null, 2))],
        ...files,
      ]);
      await fs.writeFile(filePath, archive);
      return true;
    },
  );
  async function installPortfolioArchive(buffer) {
    const entries = unzip(buffer);
    const manifest = JSON.parse(
      entries.get("manifest.json")?.toString("utf8") || "null",
    );
    if (
      !manifest ||
      manifest.format !== "ects-portfolio" ||
      manifest.portfolioFile !== "portfolio.json"
    )
      throw new Error("This file is not a supported ECTS portfolio.");
    const portfolio = JSON.parse(
      entries.get("portfolio.json")?.toString("utf8") || "null",
    );
    if (!portfolio || typeof portfolio !== "object")
      throw new Error("The portfolio data is missing or invalid.");
    const tempDir = `${dataDirectory()}-import-${Date.now()}`;
    await fs.mkdir(path.join(tempDir, "files"), { recursive: true });
    try {
      const relationshipsByPath = new Map(
        (Array.isArray(manifest.relationships) ? manifest.relationships : [])
          .filter((relationship) => typeof relationship.path === "string")
          .map((relationship) => [relationship.path, relationship]),
      );
      for (const name of manifest.files || []) {
        const segments = typeof name === "string" ? name.split("/") : [];
        if (
          typeof name !== "string" ||
          name.startsWith("/") ||
          name.includes("\\") ||
          segments.some((segment) => !segment || segment === "." || segment === "..") ||
          !["files", "projects", "documents", "images", "metadata"].includes(segments[0]) ||
          segments.length < 2
        )
          throw new Error("The archive contains an unsafe file path.");
        const relationship = relationshipsByPath.get(name);
        const legacyId = segments[0] === "files"
          ? path.posix.basename(name).split(".")[0]
          : "";
        const id = relationship?.fileRef || legacyId;
        if (!safeFileId(id))
          throw new Error("The archive contains an invalid file reference.");
        const data = entries.get(name);
        if (!data) throw new Error("A portfolio attachment is missing.");
        const extension = path.posix.extname(name) || path.extname(relationship?.fileName || "");
        await fs.writeFile(
          path.join(tempDir, "files", `${id}${extension}`),
          data,
        );
      }
      await fs.writeFile(
        path.join(tempDir, "portfolio.json"),
        JSON.stringify(portfolio),
        "utf8",
      );
      await fs.rm(dataDirectory(), { recursive: true, force: true });
      await fs.rename(tempDir, dataDirectory());
    } catch (error) {
      await fs.rm(tempDir, { recursive: true, force: true });
      throw error;
    }
    return portfolio;
  }
  ipcMain.handle("portfolio:import-archive", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: "Open ECTS portfolio",
      properties: ["openFile"],
      filters: [{ name: "ECTS Portfolio", extensions: ["ects-portfolio"] }],
    });
    if (canceled || !filePaths[0]) return null;
    return installPortfolioArchive(await fs.readFile(filePaths[0]));
  });
  ipcMain.handle("portfolio:load-example", async () => {
    const examplePath = path.join(__dirname, "examples", "showcase.ects-portfolio");
    return installPortfolioArchive(await fs.readFile(examplePath));
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on("window-all-closed", () => {
  if (isQuitting || process.platform !== "darwin") app.quit();
});
app.on("before-quit", (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  const windows = [...mainWindows].filter((window) => !window.isDestroyed());
  if (!windows.length) {
    app.quit();
    return;
  }
  windows.forEach((window) => window.close());
});
