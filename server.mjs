import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, extname, join, normalize, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createClient } from "@supabase/supabase-js";

const ROOT = resolve(".");

function loadDotEnv() {
  const envPath = join(ROOT, ".env");
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const PORT = Number(process.env.PORT || 4173);
const DB_PATH = join(ROOT, "data", "sprite-pipeline.sqlite");
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "";
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || "sprite-pipeline";
const SUPABASE_STORAGE_PUBLIC = process.env.SUPABASE_STORAGE_PUBLIC === "true";
const SPRITE_TARGET_APPARENT_HEIGHT = Number(process.env.SPRITE_TARGET_APPARENT_HEIGHT || 218);
const SPRITE_TARGET_APPARENT_HEIGHT_TOLERANCE = Number(process.env.SPRITE_TARGET_APPARENT_HEIGHT_TOLERANCE || 18);
const SPRITE_SCALE_DENSITY_RATIO = Number(process.env.SPRITE_SCALE_DENSITY_RATIO || 0.12);
const SPRITE_SCALE_MIN_PIXELS = Number(process.env.SPRITE_SCALE_MIN_PIXELS || 6);
const SPRITE_BACKGROUND_TOLERANCE = Number(process.env.SPRITE_BACKGROUND_TOLERANCE || 24);
const SPRITE_CONTOUR_RADIUS = Number(process.env.SPRITE_CONTOUR_RADIUS || 2);
const SPRITE_BACKGROUND_COLOR = process.env.SPRITE_BACKGROUND_COLOR || "auto";
const SPRITE_PALETTE_LOCK = process.env.SPRITE_PALETTE_LOCK !== "false";
const ITEM_ICON_BASE_PROMPT = "Ícone de item RPG 2D, fantasia medieval, objeto isolado e centralizado, fundo transparente, sem texto, sem personagem, alta definição, silhueta clara, iluminação suave, estilo consistente entre os itens, formato PNG 512x512.";
const ITEM_ICON_CANVAS_SIZE = "512x512";
const ITEM_ICON_GENERATION_SIZE = "1024x1024";
const ITEM_ICON_MIN_MARGIN = Number(process.env.ITEM_ICON_MIN_MARGIN || 48);
const SKILL_VFX_BASE_PROMPT = "Efeito visual de skill para RPG 2D em pixel art, fantasia medieval, sprite sheet com fundo transparente real, leitura clara em baixa resolucao, silhueta e contorno consistentes com as artes de personagens do Dream Path RPG.";
const SKILL_VFX_GENERATION_SIZE = "1024x1024";
const SKILL_VFX_DEFAULT_FRAME_SIZE = "256x256";
const SKILL_VFX_DEFAULT_GRID = "3x2";
const SKILL_VFX_DEFAULT_FRAMES = 6;
const SKILL_VFX_DEFAULT_FPS = 12;
const SKILL_VFX_MIN_MARGIN = Number(process.env.SKILL_VFX_MIN_MARGIN || 16);
const supabase = SUPABASE_URL && SUPABASE_SECRET_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })
  : null;
let supabaseFailure = null;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const SCANNED_REFERENCE_DIRS = [
  "docs/art",
  "docs/art/sprite-previews",
  "docs/art/production-sheets",
  "src/assets",
  "art-pipeline/references",
];
const STATE_ORDER = ["concept", "idle", "run", "attack", "hit", "death"];
const STATE_SPECS = {
  concept: {
    frames: 1,
    fps: 1,
    grid: "1x1",
    sourceState: null,
    description: "single full-body identity concept pose",
  },
  idle: {
    frames: 4,
    fps: 8,
    grid: "2x2",
    sourceState: "concept",
    description: "subtle breathing idle loop",
  },
  run: {
    frames: 6,
    fps: 12,
    grid: "3x2",
    sourceState: "idle",
    description: "short agile side-view run cycle",
  },
  attack: {
    frames: 6,
    fps: 12,
    grid: "3x2",
    sourceState: "idle",
    description: "clear weapon attack anticipation, strike and recovery",
  },
  hit: {
    frames: 3,
    fps: 12,
    grid: "3x1",
    sourceState: "idle",
    description: "quick readable damage reaction",
  },
  death: {
    frames: 6,
    fps: 10,
    grid: "3x2",
    sourceState: "idle",
    description: "collapse animation ending in a static defeated pose",
  },
};

mkdirSync(join(ROOT, "data"), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

function isSupabaseEnabled() {
  return Boolean(supabase);
}

function supabaseStatus() {
  if (supabaseFailure) return supabaseFailure.status;
  if (!SUPABASE_URL && SUPABASE_SECRET_KEY) return "missing_url";
  if (!SUPABASE_SECRET_KEY && SUPABASE_URL) return "missing_secret";
  if (!SUPABASE_URL && !SUPABASE_SECRET_KEY) return "disabled";
  return "enabled";
}

function classifySupabaseError(error) {
  const message = error?.message || String(error);
  if (message.includes("Could not find the table") || message.includes("schema cache")) {
    return { status: "schema_missing", message };
  }
  if (message.includes("Invalid API key") || message.includes("JWT")) {
    return { status: "auth_error", message };
  }
  return { status: "connection_error", message };
}

function shouldUseSupabase() {
  return isSupabaseEnabled() && !supabaseFailure;
}

function now() {
  return new Date().toISOString();
}

function relPath(filePath) {
  return relative(ROOT, resolve(filePath)).replaceAll("\\", "/");
}

function safeResolve(inputPath) {
  const cleanInput = String(inputPath || "").replaceAll("/", sep);
  const full = resolve(ROOT, normalize(cleanInput));
  if (full !== ROOT && !full.startsWith(ROOT + sep)) {
    throw Object.assign(new Error("Path outside workspace."), { statusCode: 400 });
  }
  return full;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function ensureSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS characters (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      family TEXT DEFAULT '',
      role TEXT DEFAULT '',
      tier TEXT DEFAULT '',
      first_stage INTEGER DEFAULT 1,
      facing TEXT DEFAULT 'right',
      master_frame TEXT DEFAULT '256x256',
      runtime_frame TEXT DEFAULT '128x128',
      palette_json TEXT DEFAULT '{}',
      silhouette TEXT DEFAULT '',
      outfit TEXT DEFAULT '',
      weapon TEXT DEFAULT '',
      approval_status TEXT DEFAULT 'planned',
      version INTEGER DEFAULT 1,
      next_action TEXT DEFAULT 'Criar conceito',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS states (
      character_id TEXT NOT NULL,
      state TEXT NOT NULL,
      status TEXT DEFAULT 'planned',
      path TEXT,
      storage_bucket TEXT,
      storage_path TEXT,
      public_url TEXT,
      version INTEGER DEFAULT 1,
      frames INTEGER,
      fps INTEGER,
      validation_report TEXT,
      contact_sheet TEXT,
      animated_preview TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (character_id, state),
      FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      state TEXT NOT NULL,
      path TEXT UNIQUE,
      storage_bucket TEXT,
      storage_path TEXT UNIQUE,
      public_url TEXT,
      kind TEXT DEFAULT 'source',
      status TEXT DEFAULT 'draft',
      frame_count INTEGER,
      fps INTEGER,
      validation_report TEXT,
      contact_sheet TEXT,
      animated_preview TEXT,
      export_path TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS references_gallery (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT,
      title TEXT NOT NULL,
      path TEXT UNIQUE,
      storage_bucket TEXT,
      storage_path TEXT UNIQUE,
      public_url TEXT,
      kind TEXT DEFAULT 'style reference',
      priority TEXT DEFAULT 'auxiliary',
      classification_json TEXT DEFAULT '[]',
      notes TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      state TEXT NOT NULL,
      kind TEXT DEFAULT 'regeneration',
      status TEXT NOT NULL,
      instruction TEXT NOT NULL,
      prompt TEXT NOT NULL,
      source_asset_path TEXT,
      output_path TEXT,
      raw_output_path TEXT,
      validation_report TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      state TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      job_id INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE,
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS item_icons (
      item_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      item_class TEXT DEFAULT '',
      family TEXT DEFAULT '',
      slot TEXT DEFAULT '',
      phase_range TEXT DEFAULT '',
      effect TEXT DEFAULT '',
      visual_prompt TEXT DEFAULT '',
      status TEXT DEFAULT 'planned',
      version INTEGER DEFAULT 1,
      path TEXT,
      storage_bucket TEXT,
      storage_path TEXT UNIQUE,
      public_url TEXT,
      raw_path TEXT,
      validation_report TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS item_icon_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_key TEXT NOT NULL,
      status TEXT NOT NULL,
      instruction TEXT NOT NULL,
      prompt TEXT NOT NULL,
      source_item_key TEXT,
      output_path TEXT,
      raw_output_path TEXT,
      validation_report TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (item_key) REFERENCES item_icons(item_key) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS skill_vfx (
      skill_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      skill_class TEXT DEFAULT '',
      family TEXT DEFAULT '',
      vfx_type TEXT DEFAULT '',
      element TEXT DEFAULT '',
      target TEXT DEFAULT '',
      frame_count INTEGER DEFAULT 6,
      fps INTEGER DEFAULT 12,
      grid TEXT DEFAULT '3x2',
      frame_size TEXT DEFAULT '256x256',
      visual_prompt TEXT DEFAULT '',
      status TEXT DEFAULT 'planned',
      version INTEGER DEFAULT 1,
      path TEXT,
      storage_bucket TEXT,
      storage_path TEXT UNIQUE,
      public_url TEXT,
      raw_path TEXT,
      validation_report TEXT,
      contact_sheet TEXT,
      animated_preview TEXT,
      runtime_sheet TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_vfx_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      skill_key TEXT NOT NULL,
      status TEXT NOT NULL,
      instruction TEXT NOT NULL,
      prompt TEXT NOT NULL,
      source_skill_key TEXT,
      output_path TEXT,
      raw_output_path TEXT,
      validation_report TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (skill_key) REFERENCES skill_vfx(skill_key) ON DELETE CASCADE
    );
  `);

  ensureSqliteColumn("states", "storage_bucket", "TEXT");
  ensureSqliteColumn("states", "storage_path", "TEXT");
  ensureSqliteColumn("states", "public_url", "TEXT");
  ensureSqliteColumn("assets", "storage_bucket", "TEXT");
  ensureSqliteColumn("assets", "storage_path", "TEXT");
  ensureSqliteColumn("assets", "public_url", "TEXT");
  ensureSqliteColumn("references_gallery", "storage_bucket", "TEXT");
  ensureSqliteColumn("references_gallery", "storage_path", "TEXT");
  ensureSqliteColumn("references_gallery", "public_url", "TEXT");
}

function ensureSqliteColumn(table, column, type) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (!columns.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

function upsertCharacter(character) {
  const stamp = now();
  db.prepare(`
    INSERT INTO characters (
      id, display_name, family, role, tier, first_stage, facing, master_frame, runtime_frame,
      palette_json, silhouette, outfit, weapon, approval_status, version, next_action, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name=excluded.display_name,
      family=excluded.family,
      role=excluded.role,
      tier=excluded.tier,
      first_stage=excluded.first_stage,
      facing=excluded.facing,
      master_frame=excluded.master_frame,
      runtime_frame=excluded.runtime_frame,
      palette_json=excluded.palette_json,
      silhouette=excluded.silhouette,
      outfit=excluded.outfit,
      weapon=excluded.weapon,
      approval_status=excluded.approval_status,
      version=excluded.version,
      next_action=excluded.next_action,
      updated_at=excluded.updated_at
  `).run(
    character.id,
    character.displayName || character.display_name || character.id,
    character.family || "",
    character.role || "",
    character.tier || "",
    Number(character.firstStage || character.first_stage || 1),
    character.facing || "right",
    character.masterFrame || character.master_frame || "256x256",
    character.runtimeFrame || character.runtime_frame || "128x128",
    JSON.stringify(character.palette || character.palette_json || {}),
    character.silhouette || "",
    character.outfit || "",
    character.weapon || "",
    character.approvalStatus || character.approval_status || "planned",
    Number(character.version || 1),
    character.nextAction || character.next_action || nextActionForStatus(character.approvalStatus || character.approval_status || "planned"),
    stamp,
    stamp,
  );
}

function upsertState(characterId, stateName, state) {
  const stamp = now();
  db.prepare(`
    INSERT INTO states (
      character_id, state, status, path, storage_bucket, storage_path, public_url, version, frames, fps, validation_report,
      contact_sheet, animated_preview, notes, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(character_id, state) DO UPDATE SET
      status=excluded.status,
      path=excluded.path,
      storage_bucket=excluded.storage_bucket,
      storage_path=excluded.storage_path,
      public_url=excluded.public_url,
      version=excluded.version,
      frames=excluded.frames,
      fps=excluded.fps,
      validation_report=excluded.validation_report,
      contact_sheet=excluded.contact_sheet,
      animated_preview=excluded.animated_preview,
      notes=excluded.notes,
      updated_at=excluded.updated_at
  `).run(
    characterId,
    stateName,
    state?.status || "planned",
    state?.path || null,
    state?.storageBucket || state?.storage_bucket || null,
    state?.storagePath || state?.storage_path || null,
    state?.publicUrl || state?.public_url || null,
    Number(state?.version || 1),
    state?.frames || null,
    state?.fps || null,
    state?.validationReport || state?.validation_report || null,
    state?.contactSheet || state?.contact_sheet || null,
    state?.animatedPreview || state?.animated_preview || null,
    state?.notes || "",
    stamp,
    stamp,
  );
}

function upsertAsset(asset) {
  const stamp = now();
  const existing = asset.storagePath
    ? db.prepare("SELECT id FROM assets WHERE storage_path = ?").get(asset.storagePath)
    : db.prepare("SELECT id FROM assets WHERE path = ?").get(asset.path);
  if (existing) {
    db.prepare(`
      UPDATE assets
      SET character_id=?, state=?, path=?, storage_bucket=?, storage_path=?, public_url=?, kind=?, status=?, frame_count=?, fps=?, validation_report=?,
          contact_sheet=?, animated_preview=?, export_path=?, notes=?, updated_at=?
      WHERE id=?
    `).run(
      asset.characterId,
      asset.state,
      asset.path || null,
      asset.storageBucket || null,
      asset.storagePath || null,
      asset.publicUrl || null,
      asset.kind || "source",
      asset.status || "draft",
      asset.frameCount || null,
      asset.fps || null,
      asset.validationReport || null,
      asset.contactSheet || null,
      asset.animatedPreview || null,
      asset.exportPath || null,
      asset.notes || "",
      stamp,
      existing.id,
    );
    return existing.id;
  }

  return Number(db.prepare(`
    INSERT INTO assets (
      character_id, state, path, storage_bucket, storage_path, public_url, kind, status, frame_count, fps, validation_report,
      contact_sheet, animated_preview, export_path, notes, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    asset.characterId,
    asset.state,
    asset.path || null,
    asset.storageBucket || null,
    asset.storagePath || null,
    asset.publicUrl || null,
    asset.kind || "source",
    asset.status || "draft",
    asset.frameCount || null,
    asset.fps || null,
    asset.validationReport || null,
    asset.contactSheet || null,
    asset.animatedPreview || null,
    asset.exportPath || null,
    asset.notes || "",
    stamp,
    stamp,
  ).lastInsertRowid);
}

function addReference(reference) {
  const stamp = now();
  const existing = reference.storagePath
    ? db.prepare("SELECT id FROM references_gallery WHERE storage_path = ?").get(reference.storagePath)
    : reference.path
    ? db.prepare("SELECT id FROM references_gallery WHERE path = ?").get(reference.path)
    : db.prepare("SELECT id FROM references_gallery WHERE path IS NULL AND title = ? AND COALESCE(character_id, '') = COALESCE(?, '')")
      .get(reference.title, reference.characterId || null);
  if (existing) {
    db.prepare(`
      UPDATE references_gallery
      SET character_id=?, title=?, path=?, storage_bucket=?, storage_path=?, public_url=?,
          kind=?, priority=?, classification_json=?, notes=?, active=?, updated_at=?
      WHERE id=?
    `).run(
      reference.characterId || null,
      reference.title,
      reference.path || null,
      reference.storageBucket || null,
      reference.storagePath || null,
      reference.publicUrl || null,
      reference.kind || "style reference",
      reference.priority || "auxiliary",
      JSON.stringify(reference.classification || []),
      reference.notes || "",
      reference.active === false ? 0 : 1,
      stamp,
      existing.id,
    );
    return existing.id;
  }

  return Number(db.prepare(`
    INSERT INTO references_gallery (
      character_id, title, path, storage_bucket, storage_path, public_url,
      kind, priority, classification_json, notes, active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    reference.characterId || null,
    reference.title,
    reference.path || null,
    reference.storageBucket || null,
    reference.storagePath || null,
    reference.publicUrl || null,
    reference.kind || "style reference",
    reference.priority || "auxiliary",
    JSON.stringify(reference.classification || []),
    reference.notes || "",
    reference.active === false ? 0 : 1,
    stamp,
    stamp,
  ).lastInsertRowid);
}

function dedupeReferences() {
  const duplicates = db.prepare(`
    SELECT id
    FROM (
      SELECT id,
        ROW_NUMBER() OVER (
          PARTITION BY COALESCE(path, ''), title, COALESCE(character_id, '')
          ORDER BY id
        ) AS row_number
      FROM references_gallery
    )
    WHERE row_number > 1
  `).all();
  for (const duplicate of duplicates) {
    db.prepare("DELETE FROM references_gallery WHERE id = ?").run(duplicate.id);
  }
}

function seedFromCatalog() {
  const catalogPath = join(ROOT, "art-pipeline", "catalog", "monsters.json");
  const catalog = readJson(catalogPath, { monsters: [] });
  for (const monster of catalog.monsters || []) {
    upsertCharacter(monster);
    const states = monster.states || {};
    for (const [stateName, state] of Object.entries(states)) {
      upsertState(monster.id, stateName, state);
      if (state?.path && existsSync(safeResolve(state.path))) {
        upsertAsset({
          characterId: monster.id,
          state: stateName,
          path: state.path,
          kind: "source",
          status: state.status || "draft",
          frameCount: state.frames || null,
          fps: state.fps || null,
          validationReport: state.validationReport || null,
          contactSheet: state.contactSheet || null,
          animatedPreview: state.animatedPreview || null,
          notes: state.notes || "",
        });
      }
    }

    for (const reference of monster.auxiliaryReferences || []) {
      addReference({
        characterId: monster.id,
        title: reference.title || reference.id || reference.path || `${monster.id} reference`,
        path: reference.path && existsSync(safeResolve(reference.path)) ? reference.path : null,
        kind: reference.kind || "style reference",
        priority: reference.priority || (reference.kind?.includes("identity") ? "identity" : "auxiliary"),
        classification: reference.classification || [reference.kind || "style reference"],
        notes: reference.notes || "",
        active: reference.active !== false,
      });
    }
  }

  const indexPath = join(ROOT, "art-pipeline", "references", "reference-index.json");
  const index = readJson(indexPath, { conversationReferences: [] });
  for (const reference of index.conversationReferences || []) {
    addReference({
      characterId: reference.characterId || null,
      title: reference.id || "conversation-reference",
      path: reference.path || null,
      kind: reference.classification?.[0] || "identity reference",
      priority: reference.priority || "auxiliary",
      classification: reference.classification || [],
      notes: reference.notes || "",
    });
  }
}

function classifyReference(filePath) {
  const path = relPath(filePath);
  const lower = path.toLowerCase();
  if (lower.includes("/style-lock/")) return ["identity reference", "style reference", "palette reference"];
  if (lower.includes("/style-library/")) return ["style reference", "palette reference"];
  if (lower.includes("/production-sheets/")) return ["animation reference", "framing reference"];
  if (lower.includes("/sprite-previews/")) return ["animation reference", "proportion reference"];
  if (lower.includes("/src/assets/")) return ["runtime reference", "style reference"];
  return ["style reference"];
}

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    if (entry.isFile()) files.push(full);
  }
  return files;
}

function scanReferences() {
  for (const referenceDir of SCANNED_REFERENCE_DIRS) {
    const fullDir = safeResolve(referenceDir);
    for (const file of walkFiles(fullDir)) {
      if (!IMAGE_EXTENSIONS.has(extname(file).toLowerCase())) continue;
      const path = relPath(file);
      const classification = classifyReference(file);
      addReference({
        title: path.split("/").at(-1),
        path,
        kind: classification[0],
        priority: path.includes("/style-lock/") ? "identity" : "auxiliary",
        classification,
        notes: `Auto scanned from ${referenceDir}.`,
      });
    }
  }
}

function stateSpec(stateName) {
  const spec = STATE_SPECS[stateName];
  if (!spec) {
    throw Object.assign(new Error(`Estado desconhecido: ${stateName}`), { statusCode: 400 });
  }
  return spec;
}

function spriteScalePrepareArgs() {
  if (SPRITE_TARGET_APPARENT_HEIGHT <= 0) return [];
  return [
    "--target-apparent-height",
    String(SPRITE_TARGET_APPARENT_HEIGHT),
    "--scale-density-ratio",
    String(SPRITE_SCALE_DENSITY_RATIO),
    "--scale-min-pixels",
    String(SPRITE_SCALE_MIN_PIXELS),
  ];
}

function spriteScaleValidationArgs() {
  if (SPRITE_TARGET_APPARENT_HEIGHT <= 0) return [];
  return [
    "--target-apparent-height",
    String(SPRITE_TARGET_APPARENT_HEIGHT),
    "--target-apparent-height-tolerance",
    String(SPRITE_TARGET_APPARENT_HEIGHT_TOLERANCE),
    "--scale-density-ratio",
    String(SPRITE_SCALE_DENSITY_RATIO),
    "--scale-min-pixels",
    String(SPRITE_SCALE_MIN_PIXELS),
  ];
}

function isBowCharacter(character) {
  const weapon = String(character?.weapon || "").toLowerCase();
  return /arco|bow|crossbow|besta|flecha|arrow/.test(weapon);
}

function isLongEquipmentCharacter(character) {
  const weapon = String(character?.weapon || "").toLowerCase();
  return /lanc|lan|spear|pike|staff|bast|maca|mac|machad|clav|club|maul|foice|glaive|halberd|greatsword|longbow|arco|bow|crossbow|besta/.test(weapon);
}

function gridSafetyInstruction(character) {
  if (isBowCharacter(character)) {
    return "The bow, bow string, arrow, both hands, feet, clothing and every other visible part must be complete; nothing may cross into an adjacent cell or be clipped by the grid. The bow string is weapon detail, never background.";
  }
  return "The book, both hands, magic effects, feet, clothing and every other visible part must be complete; nothing may cross into an adjacent cell or be clipped by the grid.";
}

function spriteCleanupPrepareArgs(character = null) {
  const args = [
    "--background-tolerance",
    String(SPRITE_BACKGROUND_TOLERANCE),
    "--contour-radius",
    String(isBowCharacter(character) ? Math.max(3, SPRITE_CONTOUR_RADIUS) : SPRITE_CONTOUR_RADIUS),
  ];
  if (SPRITE_BACKGROUND_COLOR.toLowerCase() !== "auto") {
    args.push("--background-color", SPRITE_BACKGROUND_COLOR);
  }
  return args;
}

function stateStatusMap(states) {
  return Object.fromEntries(states.map((item) => [item.state, item.status]));
}

function nextActionFromStates(states) {
  const statuses = stateStatusMap(states);
  for (const stateName of STATE_ORDER) {
    if (stateName === "concept" && statuses.idle === "approved") continue;
    const status = statuses[stateName] || "planned";
    if (status === "approved") continue;
    if (status === "technical_pass_pending_visual_approval") return `Aprovar ${stateName}`;
    if (status === "validation_failed") return `Corrigir ${stateName}`;
    if (status.startsWith("blocked")) {
      const sourceState = stateSpec(stateName).sourceState;
      return sourceState ? `Aguardar ${sourceState}` : `Criar ${stateName}`;
    }
    return `Criar ${stateName}`;
  }
  return "Enviar para referencias";
}

function approvalStatusFromStates(states) {
  const statuses = stateStatusMap(states);
  const completeStates = ["idle", "run", "attack", "hit", "death"];
  if (completeStates.every((stateName) => statuses[stateName] === "approved")) return "complete";
  if (statuses.idle === "approved") return "in_production";
  if (statuses.concept === "approved") return "concept_approved";
  return "planned";
}

function nextActionForStatus(status) {
  if (!status || status === "planned") return "Criar conceito";
  if (status === "complete") return "Enviar para referencias";
  if (status === "concept_approved") return "Criar idle";
  if (status === "idle_approved" || status === "in_production") return "Continuar estados pendentes";
  if (status.includes("approved")) return "Criar proximo estado";
  if (status.includes("blocked")) return "Aguardar dependencia";
  if (status.includes("pending")) return "Revisar";
  return "Continuar producao";
}

const HERO_FAMILIES = new Set([
  "hero",
  "heroes",
  "warrior",
  "warriors",
  "archer",
  "archers",
  "mage",
  "mages",
  "rogue",
  "rogues",
  "ranger",
  "rangers",
  "cleric",
  "clerics",
]);

function isHeroCharacter(character) {
  return HERO_FAMILIES.has(String(character?.family || "").trim().toLowerCase());
}

function entityTypeForCharacter(character) {
  return isHeroCharacter(character) ? "hero" : "monster";
}

function entityRootForCharacter(character) {
  return isHeroCharacter(character) ? "heroes" : "monsters";
}

function paletteFromCsv(value) {
  const colors = String(value || "")
    .split(/[|,]/)
    .map((color) => color.trim())
    .filter(Boolean);
  return colors.length ? { colors } : {};
}

function storedOrCsvPalette(existingRow, csvValue) {
  if (existingRow?.palette_json) {
    try {
      const stored = JSON.parse(existingRow.palette_json);
      if (stored && typeof stored === "object" && Object.keys(stored).length) return stored;
    } catch {
      // A malformed old palette should not prevent a CSV import.
    }
  }
  return paletteFromCsv(csvValue);
}

function paletteDescription(palette) {
  if (!palette) return "catalog palette";
  if (Array.isArray(palette)) return palette.join(", ");
  if (Array.isArray(palette.colors)) return palette.colors.join(", ");
  return Object.entries(palette)
    .map(([name, value]) => `${name}: ${value}`)
    .join(", ") || "catalog palette";
}

function isIdentityReference(reference, character) {
  const sameCharacter = Boolean(reference?.characterId)
    && String(reference.characterId) === String(character?.id);
  if (!sameCharacter) return false;
  const classification = Array.isArray(reference.classification) ? reference.classification : [];
  const kind = String(reference.kind || "").toLowerCase();
  return reference.priority === "identity"
    || kind.includes("identity")
    || classification.some((item) => String(item).toLowerCase().includes("identity"));
}

function referenceUsage(reference, character) {
  return isIdentityReference(reference, character) ? "IDENTITY + STYLE" : "STYLE ONLY";
}

function scaleCompositionInstruction(character, stateName = "") {
  const hasLongEquipment = isLongEquipmentCharacter(character);
  if (isBowCharacter(character)) {
    const attackInstruction = stateName === "attack"
      ? "Use a compact draw-release-recovery motion; a short arrow may point horizontally only while remaining fully inside its own cell."
      : "Keep the bow close to the torso and use a restrained pose in every frame.";
    return [
      `Composition lock: keep the dense body close to ${SPRITE_TARGET_APPARENT_HEIGHT}px tall in the 256x256 safe area.`,
      "Archer framing: keep the complete curved bow, both tips, the taut string and any arrow inside the same 256x256 cell with at least 24px clear margin from every cell boundary.",
      "Place the bow vertically or on a compact diagonal beside the torso; never let the bow string, arrow or any bow tip span into a neighboring cell or touch the grid boundary.",
      attackInstruction,
      "The thin bow string is a deliberate weapon line, not background: preserve its dark pixel line and both anchor points, with enough contrast to remain visible on transparency.",
    ].join(" ");
  }
  if (hasLongEquipment) {
    const conceptInstruction = stateName === "concept"
      ? "For a single concept frame, hold the long weapon almost vertical or at a 60-80 degree angle, close to the torso; never use a broad horizontal pose spanning most of the cell."
      : "For animation frames, keep the weapon on a compact 45-80 degree diagonal or close to the torso in every frame; never use a broad horizontal pose that makes the body shrink.";
    return [
      `Composition lock: keep the dense body close to ${SPRITE_TARGET_APPARENT_HEIGHT}px tall in the 256x256 safe area.`,
      "Fit the entire long or heavy weapon, both feet, hands and every effect inside the 224px safe width and 221px safe height while preserving that body scale.",
      conceptInstruction,
      "Use a compact swing arc or tuck part of the shaft behind the body; never let the weapon, feet, hands or effects touch a grid boundary, get clipped or force the body to shrink.",
    ].join(" ");
  }
  return `Composition lock: keep the dense body close to ${SPRITE_TARGET_APPARENT_HEIGHT}px tall in the 256x256 safe area; keep the complete silhouette inside the safe area and compact any wide attack pose before reducing the character scale.`;
}

function compositionCorrectionInstruction(character, stateName, instruction, sourceAssetPath) {
  const correction = String(instruction || "");
  const mentionsScaleOrClipping = /escala aparente|apparent body scale|target body scale|cortad|clipped|cell edge|borda da celula|margem/i.test(correction);
  if (!mentionsScaleOrClipping && !sourceAssetPath) return "";

  const hasLongEquipment = isLongEquipmentCharacter(character);
  const sourceRule = sourceAssetPath
    ? "This is a correction pass: use the source image only to preserve character identity, palette and art style. Do not preserve its framing, scale or weapon placement when that layout violates the safe area."
    : "This is a composition correction: redraw the pose to satisfy the safe area before rendering details.";
  const weaponRule = isBowCharacter(character)
    ? "The previous archer pose was too wide because the bow, string or arrow reached a neighboring cell. Recompose every frame with the complete bow vertical or on a compact diagonal beside the torso; keep both bow tips, the string and the arrow fully inside one cell. The string is part of the weapon and must remain visible, never be removed as background."
    : hasLongEquipment
    ? stateName === "concept"
      ? "The previous pose was too wide because the long weapon was nearly horizontal. Recompose the single concept with the weapon nearly vertical or at 60-80 degrees, close to the torso, with both endpoints well inside the frame."
      : "The previous pose was too wide because the long weapon was nearly horizontal. Recompose every frame with the weapon compact and diagonal/near-vertical, keeping its full shaft and head inside the frame."
    : "Recompose the complete silhouette inside the safe area; do not make the character smaller to solve an overflow.";
  return [
    "MANDATORY COMPOSITION CORRECTION:",
    sourceRule,
    `The dense body must occupy approximately ${SPRITE_TARGET_APPARENT_HEIGHT}px of a 256px master frame, about 85% of the frame height, while the complete silhouette remains inside the inner safe area.`,
    weaponRule,
    "If the pose and the target body scale conflict, change the pose or equipment placement. Do not repeat the old layout, do not crop any limb or weapon, and do not shrink the whole character to fit.",
  ].join(" ");
}

function requestsPaletteChange(instruction) {
  return /\bpaleta\b|\bcor(?:es)?\b|\bcolor\b|\bmatiz\w*|\bhue\b|\bsaturad\w*|\bbrilho\b|\bbrightness\b|\bcontraste\b|\bcontrast\b|mais claro|mais escuro|mais quente|mais frio|\bwarm\b|\bcool\b/i.test(String(instruction || ""));
}

function needsCompositionRework(instruction) {
  return /escala aparente|apparent body scale|target body scale|cortad|clipped|cell edge|borda da celula|margem/i.test(String(instruction || ""));
}

function shouldRecomposeWithoutSource(stateName, instruction, sourceAssetPath) {
  return Boolean(sourceAssetPath) && stateName === "concept" && needsCompositionRework(instruction);
}

function shouldLockPalette(instruction, sourceAssetPath) {
  return SPRITE_PALETTE_LOCK && Boolean(sourceAssetPath) && !requestsPaletteChange(instruction);
}

function progressionInstruction(character) {
  if (!isHeroCharacter(character)) return "";

  const tier = String(character.tier || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  const firstStage = Number(character.firstStage || character.first_stage || 1);
  const isStarter = firstStage <= 1 || new Set(["base", "starter", "initial", "inicial", "common", "comum"])
    .has(tier);

  if (isStarter) {
    const family = String(character.family || "").toLowerCase();
    const classConstraint = family.includes("archer") || family.includes("arqueiro")
      ? "For a starter archer, use a plain wood bow, a small basic quiver and simple leather protection; no decorated bow, multiple quivers or precision gear."
      : family.includes("mage") || family.includes("mago")
        ? "For a starter mage, use one restrained arcane sign only: a plain short wooden staff or simple closed spellbook with a small controlled glow; no ornate grimoire, orbiting symbols or large elemental spectacle."
        : family.includes("warrior") || family.includes("guerreiro")
          ? "For a starter warrior, use a basic wood or iron axe with a simple handle, cloth or leather protection and at most a small metal plate; no full armor, crest, spikes or decorated war gear."
          : "Use a plain entry-level version of the catalog weapon and outfit, with practical cloth or leather protection.";
    return [
      "Progression profile: LEVEL 1 STARTER HERO, a newly recruited adventurer.",
      "The character must visibly look inexperienced and modest in equipment while remaining polished, readable and appealing pixel art.",
      "Use a low equipment budget: one simple primary weapon from the catalog, basic cloth or worn leather, minimal protection and only a few practical accessories.",
      "Keep the catalog class identity, weapon category and color palette, but simplify every material into an entry-level version: plain wood or iron, small basic quiver or pouch, simple hood, belt, boots or gloves.",
      "This starter profile takes priority over decorative adjectives in the catalog: preserve the class idea and readable silhouette, but downgrade ornament, material quality and visual complexity.",
      "The catalog weapon must remain recognizable, but words such as large or war-grade describe its class silhouette and readability, not an ornate or high-tier item.",
      "Do not add ornate armor, full plate, layered ceremonial clothing, elaborate jewelry, trophies, capes with complex trims, secondary weapons, large crystals, floating runes or multiple magical effects.",
      classConstraint,
      "The art quality, pixel clusters, selective outline and material separation must stay high; poor means humble gear and early progression, never low-detail rendering or unfinished art.",
    ].join(" ");
  }

  return [
    `Progression profile: ADVANCED HERO, tier ${character.tier || "specialization"}, starting at stage ${firstStage}.`,
    "Richer equipment, stronger materials and more distinctive accessories are allowed only when supported by the catalog; preserve the class identity and do not make this character look like a level 1 starter.",
  ].join(" ");
}

function defaultInstructionForState(character, stateName) {
  const spec = stateSpec(stateName);
  const layout = spec.frames === 1
    ? "one single 256x256 full-body sprite frame"
    : `${spec.frames} animation frames arranged in a ${spec.grid} grid, row-major order, one full-body frame per cell`;
  return [
    `Create the ${stateName} asset for ${character.displayName}.`,
    `Output ${layout}.`,
    `Animation goal: ${spec.description}.`,
    `Character silhouette: ${character.silhouette || "use the catalog silhouette"}.`,
    `Outfit: ${character.outfit || "use the catalog outfit"}.`,
    `Weapon: ${character.weapon || "use the catalog weapon"}.`,
    `Family: ${character.family || "catalog family"}; role: ${character.role || "catalog role"}; tier: ${character.tier || "catalog tier"}.`,
    progressionInstruction(character),
    `Palette: ${paletteDescription(character.palette)}.`,
    "Color lock: preserve the reference hue, brightness, saturation, outline darkness and material palette; do not apply a bright filter or warm/cool color wash unless explicitly requested.",
    "Grid safety: every frame must be fully contained in its own cell with at least 24px transparent margin from every cell boundary.",
    gridSafetyInstruction(character),
    `Entity type: ${entityTypeForCharacter(character)}.`,
    isHeroCharacter(character)
      ? "This is an original hero character, never a goblin or another monster, even when style references depict monsters."
      : "Keep the character as the requested creature; do not copy the identity of another reference character.",
    "Keep the same facing, anatomy, palette family, outline weight, feet baseline and apparent scale across every frame.",
    scaleCompositionInstruction(character, stateName),
    "Do not add labels, frame numbers, separators, shadows, UI, background, watermark or extra characters.",
  ].join("\n");
}

function syncCharacterWorkflow(characterId) {
  const states = db.prepare("SELECT * FROM states WHERE character_id = ? ORDER BY state").all(characterId).map(hydrateState);
  db.prepare("UPDATE characters SET approval_status=?, next_action=?, updated_at=? WHERE id=?")
    .run(approvalStatusFromStates(states), nextActionFromStates(states), now(), characterId);
}

function syncAllCharacterWorkflows() {
  const characterIds = db.prepare("SELECT id FROM characters").all().map((row) => row.id);
  for (const characterId of characterIds) {
    syncCharacterWorkflow(characterId);
  }
}

function resetDownstreamAfterConceptApproval(characterId) {
  const downstreamStates = ["idle", "run", "attack", "hit", "death"];
  const placeholders = downstreamStates.map(() => "?").join(",");
  db.prepare(`
    UPDATE assets
    SET status='superseded', updated_at=?
    WHERE character_id=? AND state IN (${placeholders}) AND status <> 'superseded'
  `).run(now(), characterId, ...downstreamStates);
  db.prepare(`
    UPDATE jobs
    SET status='superseded', error=COALESCE(error, 'Superseded after concept approval.'), updated_at=?
    WHERE character_id=? AND state IN (${placeholders}) AND status NOT IN ('superseded', 'failed')
  `).run(now(), characterId, ...downstreamStates);
  for (const stateName of downstreamStates) {
    db.prepare("UPDATE states SET status=?, updated_at=? WHERE character_id=? AND state=?")
      .run(stateName === "idle" ? "planned" : "blocked_until_idle", now(), characterId, stateName);
  }
}

function latestApprovedAsset(characterId, stateName) {
  const state = db.prepare("SELECT status FROM states WHERE character_id = ? AND state = ?").get(characterId, stateName);
  if (state && state.status !== "approved") return null;
  const row = db.prepare(`
    SELECT * FROM assets
    WHERE character_id = ? AND state = ? AND status = 'approved'
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `).get(characterId, stateName);
  return row ? hydrateAsset(row) : null;
}

function requiredSourceForState(characterId, stateName) {
  const sourceState = stateSpec(stateName).sourceState;
  if (!sourceState) return null;
  const sourceAsset = latestApprovedAsset(characterId, sourceState);
  if (!sourceAsset) {
    throw Object.assign(
      new Error(`Antes de gerar ${stateName}, aprove o estado ${sourceState}.`),
      { statusCode: 400 },
    );
  }
  return sourceAsset;
}

function assetPreviewFields(asset, validation) {
  return {
    frameCount: validation.frameCount || asset.frameCount || stateSpec(asset.state).frames,
    fps: asset.fps || stateSpec(asset.state).fps,
    validationReport: asset.validationReport || validation.outputs?.report || null,
    contactSheet: asset.contactSheet || validation.outputs?.contactSheet || null,
    animatedPreview: asset.animatedPreview || validation.outputs?.animatedPreviewUpscaled || validation.outputs?.animatedPreview || null,
  };
}

function syncStateFromAsset(asset, status, validation) {
  const preview = assetPreviewFields(asset, validation);
  upsertState(asset.characterId, asset.state, {
    status,
    path: asset.path || null,
    storageBucket: asset.storageBucket || null,
    storagePath: asset.storagePath || null,
    publicUrl: asset.publicUrl || null,
    version: 1,
    frames: preview.frameCount,
    fps: preview.fps,
    validationReport: preview.validationReport,
    contactSheet: preview.contactSheet,
    animatedPreview: preview.animatedPreview,
    notes: asset.notes || "",
  });
  syncCharacterWorkflow(asset.characterId);
}

function getLocalDashboard() {
  const characters = db.prepare("SELECT * FROM characters ORDER BY family, first_stage, id").all().map(hydrateCharacter);
  const states = db.prepare("SELECT * FROM states ORDER BY character_id, state").all().map(hydrateState);
  const assets = db.prepare("SELECT * FROM assets ORDER BY updated_at DESC, id DESC").all().map(hydrateAsset);
  const references = db.prepare("SELECT * FROM references_gallery ORDER BY priority DESC, active DESC, title").all().map(hydrateReference);
  const jobs = db.prepare("SELECT * FROM jobs ORDER BY id DESC LIMIT 80").all().map(hydrateJob);
  const messages = db.prepare("SELECT * FROM messages ORDER BY id ASC").all();
  const itemIcons = db.prepare("SELECT * FROM item_icons ORDER BY family, item_class, item_key").all().map(hydrateItemIcon);
  const itemIconJobs = db.prepare("SELECT * FROM item_icon_jobs ORDER BY id DESC LIMIT 120").all().map(hydrateItemIconJob);
  const skillVfx = db.prepare("SELECT * FROM skill_vfx ORDER BY family, skill_class, skill_key").all().map(hydrateSkillVfx);
  const skillVfxJobs = db.prepare("SELECT * FROM skill_vfx_jobs ORDER BY id DESC LIMIT 120").all().map(hydrateSkillVfxJob);

  return {
    api: {
      imageGenerationEnabled: Boolean(process.env.OPENAI_API_KEY),
      imageModel: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
      backend: "sqlite",
      supabaseStatus: supabaseStatus(),
      database: relPath(DB_PATH),
    },
    characters,
    states,
    assets,
    references,
    jobs,
    messages,
    itemIcons,
    itemIconJobs,
    itemIconsStatus: "ready",
    skillVfx,
    skillVfxJobs,
    skillVfxStatus: "ready",
  };
}

function hydrateCharacter(row) {
  return {
    id: row.id,
    displayName: row.display_name,
    family: row.family,
    entityType: entityTypeForCharacter({ family: row.family }),
    role: row.role,
    tier: row.tier,
    firstStage: row.first_stage,
    facing: row.facing,
    masterFrame: row.master_frame,
    runtimeFrame: row.runtime_frame,
    palette: JSON.parse(row.palette_json || "{}"),
    silhouette: row.silhouette,
    outfit: row.outfit,
    weapon: row.weapon,
    approvalStatus: row.approval_status,
    version: row.version,
    nextAction: row.next_action,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateState(row) {
  return {
    characterId: row.character_id,
    state: row.state,
    status: row.status,
    path: row.path,
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    publicUrl: row.public_url,
    version: row.version,
    frames: row.frames,
    fps: row.fps,
    validationReport: row.validation_report,
    contactSheet: row.contact_sheet,
    animatedPreview: row.animated_preview,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateAsset(row) {
  return {
    id: row.id,
    characterId: row.character_id,
    state: row.state,
    path: row.path,
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    publicUrl: row.public_url,
    url: row.public_url || null,
    kind: row.kind,
    status: row.status,
    frameCount: row.frame_count,
    fps: row.fps,
    validationReport: row.validation_report,
    contactSheet: row.contact_sheet,
    animatedPreview: row.animated_preview,
    exportPath: row.export_path,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateReference(row) {
  return {
    id: row.id,
    characterId: row.character_id,
    title: row.title,
    path: row.path,
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    publicUrl: row.public_url,
    url: row.public_url || null,
    kind: row.kind,
    priority: row.priority,
    classification: JSON.parse(row.classification_json || "[]"),
    notes: row.notes,
    active: Boolean(row.active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateJob(row) {
  return {
    id: row.id,
    characterId: row.character_id,
    state: row.state,
    kind: row.kind,
    status: row.status,
    instruction: row.instruction,
    prompt: row.prompt,
    sourceAssetPath: row.source_asset_path,
    outputPath: row.output_path,
    rawOutputPath: row.raw_output_path,
    validationReport: row.validation_report,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toCharacterRow(character) {
  return {
    id: character.id,
    display_name: character.displayName || character.display_name || character.id,
    family: character.family || "",
    role: character.role || "",
    tier: character.tier || "",
    first_stage: Number(character.firstStage || character.first_stage || 1),
    facing: character.facing || "right",
    master_frame: character.masterFrame || character.master_frame || "256x256",
    runtime_frame: character.runtimeFrame || character.runtime_frame || "128x128",
    palette_json: JSON.stringify(character.palette || character.palette_json || {}),
    silhouette: character.silhouette || "",
    outfit: character.outfit || "",
    weapon: character.weapon || "",
    approval_status: character.approvalStatus || character.approval_status || "planned",
    version: Number(character.version || 1),
    next_action: character.nextAction || character.next_action || nextActionForStatus(character.approvalStatus || character.approval_status || "planned"),
    updated_at: now(),
  };
}

function toStateRow(characterId, stateName, state = {}) {
  return {
    character_id: characterId,
    state: stateName,
    status: state.status || "planned",
    path: state.path || null,
    storage_bucket: state.storageBucket || state.storage_bucket || null,
    storage_path: state.storagePath || state.storage_path || null,
    public_url: state.publicUrl || state.public_url || null,
    version: Number(state.version || 1),
    frames: state.frames || null,
    fps: state.fps || null,
    validation_report: state.validationReport || state.validation_report || null,
    contact_sheet: state.contactSheet || state.contact_sheet || null,
    animated_preview: state.animatedPreview || state.animated_preview || null,
    notes: state.notes || "",
    updated_at: now(),
  };
}

function toAssetRow(asset) {
  return {
    character_id: asset.characterId || asset.character_id,
    state: asset.state,
    path: asset.path || null,
    storage_bucket: asset.storageBucket || asset.storage_bucket || null,
    storage_path: asset.storagePath || asset.storage_path || null,
    public_url: asset.publicUrl || asset.public_url || null,
    kind: asset.kind || "source",
    status: asset.status || "draft",
    frame_count: asset.frameCount || asset.frame_count || null,
    fps: asset.fps || null,
    validation_report: asset.validationReport || asset.validation_report || null,
    contact_sheet: asset.contactSheet || asset.contact_sheet || null,
    animated_preview: asset.animatedPreview || asset.animated_preview || null,
    export_path: asset.exportPath || asset.export_path || null,
    notes: asset.notes || "",
    updated_at: now(),
  };
}

function toReferenceRow(reference) {
  return {
    character_id: reference.characterId || reference.character_id || null,
    title: reference.title,
    path: reference.path || null,
    storage_bucket: reference.storageBucket || reference.storage_bucket || null,
    storage_path: reference.storagePath || reference.storage_path || null,
    public_url: reference.publicUrl || reference.public_url || null,
    kind: reference.kind || "style reference",
    priority: reference.priority || "auxiliary",
    classification_json: JSON.stringify(reference.classification || []),
    notes: reference.notes || "",
    active: reference.active !== false,
    updated_at: now(),
  };
}

function toItemIconRow(item) {
  return {
    item_key: item.itemKey || item.item_key,
    name: item.name || item.nome || item.itemKey || item.item_key,
    item_class: item.itemClass || item.item_class || item.classe || "",
    family: item.family || item.familia || "",
    slot: item.slot || "",
    phase_range: item.phaseRange || item.phase_range || item.faixaFase || item.faixa_fase || "",
    effect: item.effect || item.efeito || "",
    visual_prompt: item.visualPrompt || item.visual_prompt || item.promptVisual || item.prompt_visual || "",
    status: item.status || "planned",
    version: Number(item.version || 1),
    path: item.path || null,
    storage_bucket: item.storageBucket || item.storage_bucket || null,
    storage_path: item.storagePath || item.storage_path || null,
    public_url: item.publicUrl || item.public_url || null,
    raw_path: item.rawPath || item.raw_path || null,
    validation_report: item.validationReport || item.validation_report || null,
    notes: item.notes || "",
    updated_at: now(),
  };
}

function toItemIconJobRow(job) {
  return {
    item_key: job.itemKey || job.item_key,
    status: job.status || "queued",
    instruction: job.instruction || "",
    prompt: job.prompt || "",
    source_item_key: job.sourceItemKey || job.source_item_key || null,
    output_path: job.outputPath || job.output_path || null,
    raw_output_path: job.rawOutputPath || job.raw_output_path || null,
    validation_report: job.validationReport || job.validation_report || null,
    error: job.error || null,
    updated_at: now(),
  };
}

function assertSupabase(result) {
  if (result.error) {
    const error = new Error(result.error.message || "Supabase request failed.");
    error.statusCode = 500;
    throw error;
  }
  return result.data;
}

async function signedStorageUrl(bucket, storagePath) {
  if (!storagePath || !supabase) return null;
  if (SUPABASE_STORAGE_PUBLIC) {
    return supabase.storage.from(bucket).getPublicUrl(storagePath).data.publicUrl;
  }
  const result = await supabase.storage.from(bucket).createSignedUrl(storagePath, 60 * 60);
  if (result.error) return null;
  return result.data?.signedUrl || null;
}

async function enrichAssetUrls(asset) {
  const bucket = asset.storageBucket || SUPABASE_BUCKET;
  const url = asset.publicUrl || await signedStorageUrl(bucket, asset.storagePath);
  const contactSheetUrl = await signedStorageUrl(bucket, asset.contactSheet);
  const animatedPreviewUrl = await signedStorageUrl(bucket, asset.animatedPreview);
  const validationReportUrl = await signedStorageUrl(bucket, asset.validationReport);
  const exportUrl = await signedStorageUrl(bucket, asset.exportPath);
  return {
    ...asset,
    url,
    contactSheetUrl,
    animatedPreviewUrl,
    validationReportUrl,
    exportUrl,
  };
}

async function enrichStateUrls(state) {
  const bucket = state.storageBucket || SUPABASE_BUCKET;
  return {
    ...state,
    url: state.publicUrl || await signedStorageUrl(bucket, state.storagePath),
    contactSheetUrl: await signedStorageUrl(bucket, state.contactSheet),
    animatedPreviewUrl: await signedStorageUrl(bucket, state.animatedPreview),
    validationReportUrl: await signedStorageUrl(bucket, state.validationReport),
  };
}

async function enrichReferenceUrls(reference) {
  const bucket = reference.storageBucket || SUPABASE_BUCKET;
  return {
    ...reference,
    url: reference.publicUrl || await signedStorageUrl(bucket, reference.storagePath),
  };
}

async function enrichItemIconUrls(item) {
  const bucket = item.storageBucket || SUPABASE_BUCKET;
  const url = item.publicUrl || await signedStorageUrl(bucket, item.storagePath);
  return {
    ...item,
    url,
    iconUrl: url,
    validationReportUrl: await signedStorageUrl(bucket, item.validationReport),
  };
}

function storagePathForLocal(localPath, prefix) {
  const clean = relPath(safeResolve(localPath)).replaceAll("\\", "/");
  return `${prefix}/${clean}`.replaceAll("//", "/");
}

async function uploadLocalFile(localPath, storagePath) {
  if (!localPath) return null;
  const full = safeResolve(localPath);
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  const content = readFileSync(full);
  const result = await supabase.storage.from(SUPABASE_BUCKET).upload(storagePath, content, {
    contentType: mimeType(full).split(";")[0],
    upsert: true,
  });
  assertSupabase(result);
  return {
    storageBucket: SUPABASE_BUCKET,
    storagePath,
    publicUrl: SUPABASE_STORAGE_PUBLIC
      ? supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(storagePath).data.publicUrl
      : null,
  };
}

async function downloadStorageFile(bucket, storagePath, localPath) {
  const result = await supabase.storage.from(bucket || SUPABASE_BUCKET).download(storagePath);
  assertSupabase(result);
  const arrayBuffer = await result.data.arrayBuffer();
  const full = safeResolve(localPath);
  mkdirSync(resolve(full, ".."), { recursive: true });
  writeFileSync(full, Buffer.from(arrayBuffer));
  return relPath(full);
}

async function localPathForRemoteAsset(asset) {
  if (asset.path && existsSync(safeResolve(asset.path))) return asset.path;
  if (!asset.storagePath) return null;
  return downloadStorageFile(
    asset.storageBucket || SUPABASE_BUCKET,
    asset.storagePath,
    `.cache/supabase/${asset.storagePath}`,
  );
}

async function upsertCharacterSupabase(character) {
  const row = toCharacterRow(character);
  const data = assertSupabase(await supabase.from("characters").upsert(row, { onConflict: "id" }).select().single());
  return hydrateCharacter(data);
}

async function upsertStateSupabase(characterId, stateName, state = {}) {
  const data = assertSupabase(
    await supabase.from("states").upsert(toStateRow(characterId, stateName, state), { onConflict: "character_id,state" }).select().single(),
  );
  return hydrateState(data);
}

async function ensureInitialStatesSupabase(characterId) {
  for (const stateName of STATE_ORDER) {
    const result = await supabase
      .from("states")
      .select("character_id,state")
      .eq("character_id", characterId)
      .eq("state", stateName)
      .maybeSingle();
    assertSupabase(result);
    if (!result.data) {
      await upsertStateSupabase(characterId, stateName, { status: initialStateStatus(stateName), version: 1 });
    }
  }
}

async function upsertAssetSupabase(asset) {
  let existing = null;
  if (asset.storagePath) {
    existing = assertSupabase(await supabase.from("assets").select("id").eq("storage_path", asset.storagePath).maybeSingle());
  }
  if (!existing && asset.path) {
    existing = assertSupabase(await supabase.from("assets").select("id").eq("path", asset.path).maybeSingle());
  }
  const row = toAssetRow(asset);
  if (existing) {
    const data = assertSupabase(await supabase.from("assets").update(row).eq("id", existing.id).select().single());
    return hydrateAsset(data).id;
  }
  const data = assertSupabase(await supabase.from("assets").insert(row).select().single());
  return hydrateAsset(data).id;
}

async function addReferenceSupabase(reference) {
  let existing = null;
  if (reference.storagePath) {
    existing = assertSupabase(await supabase.from("references_gallery").select("id").eq("storage_path", reference.storagePath).maybeSingle());
  }
  if (!existing && reference.path) {
    existing = assertSupabase(await supabase.from("references_gallery").select("id").eq("path", reference.path).maybeSingle());
  }
  if (!existing && !reference.path) {
    let query = supabase.from("references_gallery").select("id").is("path", null).eq("title", reference.title);
    query = reference.characterId ? query.eq("character_id", reference.characterId) : query.is("character_id", null);
    existing = assertSupabase(await query.maybeSingle());
  }
  const row = toReferenceRow(reference);
  if (existing) {
    const data = assertSupabase(await supabase.from("references_gallery").update(row).eq("id", existing.id).select().single());
    return hydrateReference(data).id;
  }
  const data = assertSupabase(await supabase.from("references_gallery").insert(row).select().single());
  return hydrateReference(data).id;
}

async function upsertItemIconSupabase(item, preserveCurrent = false) {
  let merged = item;
  if (preserveCurrent) {
    const existing = assertSupabase(await supabase.from("item_icons").select("*").eq("item_key", item.itemKey).maybeSingle());
    if (existing) merged = { ...hydrateItemIcon(existing), ...item };
  }
  const data = assertSupabase(await supabase.from("item_icons").upsert(toItemIconRow(merged), { onConflict: "item_key" }).select().single());
  return hydrateItemIcon(data);
}

async function updateItemIconSupabase(itemKey, changes) {
  const current = assertSupabase(await supabase.from("item_icons").select("*").eq("item_key", itemKey).maybeSingle());
  if (!current) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  const data = assertSupabase(await supabase.from("item_icons")
    .update({ ...toItemIconRow({ ...hydrateItemIcon(current), ...changes }), updated_at: now() })
    .eq("item_key", itemKey)
    .select()
    .single());
  return hydrateItemIcon(data);
}

async function insertItemIconJobSupabase(job) {
  const data = assertSupabase(await supabase.from("item_icon_jobs").insert(toItemIconJobRow(job)).select().single());
  return data.id;
}

async function updateItemIconJobSupabase(id, changes) {
  const current = assertSupabase(await supabase.from("item_icon_jobs").select("*").eq("id", id).maybeSingle());
  if (!current) throw Object.assign(new Error("Item icon job not found."), { statusCode: 404 });
  const data = assertSupabase(await supabase.from("item_icon_jobs")
    .update({ ...toItemIconJobRow({ ...hydrateItemIconJob(current), ...changes }), updated_at: now() })
    .eq("id", id)
    .select()
    .single());
  return hydrateItemIconJob(data);
}

async function upsertSkillVfxSupabase(skill, preserveCurrent = false) {
  let merged = skill;
  if (preserveCurrent) {
    const existing = assertSupabase(await supabase.from("skill_vfx").select("*").eq("skill_key", skill.skillKey).maybeSingle());
    if (existing) merged = { ...hydrateSkillVfx(existing), ...skill };
  }
  const data = assertSupabase(await supabase.from("skill_vfx").upsert(toSkillVfxRow(merged), { onConflict: "skill_key" }).select().single());
  return hydrateSkillVfx(data);
}

async function updateSkillVfxSupabase(skillKey, changes) {
  const current = assertSupabase(await supabase.from("skill_vfx").select("*").eq("skill_key", skillKey).maybeSingle());
  if (!current) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  const data = assertSupabase(await supabase.from("skill_vfx")
    .update({ ...toSkillVfxRow({ ...hydrateSkillVfx(current), ...changes }), updated_at: now() })
    .eq("skill_key", skillKey)
    .select()
    .single());
  return hydrateSkillVfx(data);
}

async function insertSkillVfxJobSupabase(job) {
  const data = assertSupabase(await supabase.from("skill_vfx_jobs").insert(toSkillVfxJobRow(job)).select().single());
  return data.id;
}

async function updateSkillVfxJobSupabase(id, changes) {
  const current = assertSupabase(await supabase.from("skill_vfx_jobs").select("*").eq("id", id).maybeSingle());
  if (!current) throw Object.assign(new Error("Skill VFX job not found."), { statusCode: 404 });
  const data = assertSupabase(await supabase.from("skill_vfx_jobs")
    .update({ ...toSkillVfxJobRow({ ...hydrateSkillVfxJob(current), ...changes }), updated_at: now() })
    .eq("id", id)
    .select()
    .single());
  return hydrateSkillVfxJob(data);
}

async function getSupabaseItemIconData() {
  try {
    const iconRows = assertSupabase(await supabase.from("item_icons").select("*").order("family").order("item_class").order("item_key"));
    const jobRows = assertSupabase(await supabase.from("item_icon_jobs").select("*").order("id", { ascending: false }).limit(120));
    return {
      itemIcons: await Promise.all(iconRows.map((row) => enrichItemIconUrls(hydrateItemIcon(row)))),
      itemIconJobs: jobRows.map(hydrateItemIconJob),
      itemIconsStatus: "ready",
    };
  } catch (error) {
    const classified = classifySupabaseError(error);
    if (classified.status === "schema_missing") {
      return { itemIcons: [], itemIconJobs: [], itemIconsStatus: "schema_missing" };
    }
    throw error;
  }
}

async function importItemIconsFromCsvSupabase(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de item."), { statusCode: 400 });
  }
  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["item_key", "nome", "classe", "familia", "slot", "faixa_fase", "efeito", "prompt_visual"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(normalizeHeader(header)));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV de icones sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const imported = [];
  const skipped = [];
  for (let index = 1; index < rows.length; index += 1) {
    const item = normalizeItemIconFromCsv(rows[index], headerMap);
    if (!item.itemKey || !item.name) {
      skipped.push({ row: index + 1, reason: "item_key ou nome vazio" });
      continue;
    }
    const existing = assertSupabase(await supabase.from("item_icons").select("item_key").eq("item_key", item.itemKey).maybeSingle());
    await upsertItemIconSupabase(item, true);
    imported.push({ row: index + 1, itemKey: item.itemKey, name: item.name, action: existing ? "updated" : "created" });
  }
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
  };
}

async function seedSupabaseFromLocalIfEmpty() {
  const countResult = await supabase.from("characters").select("id", { count: "exact", head: true });
  assertSupabase(countResult);
  if ((countResult.count || 0) > 0) return { migrated: false };
  return syncLocalToSupabase();
}

async function syncLocalToSupabase() {
  const local = getLocalDashboard();
  const migrated = {
    characters: 0,
    states: 0,
    assets: 0,
    references: 0,
    itemIcons: 0,
    skillVfx: 0,
  };

  for (const character of local.characters) {
    await upsertCharacterSupabase(character);
    migrated.characters += 1;
  }

  for (const state of local.states) {
    let storage = null;
    if (state.path && existsSync(safeResolve(state.path))) {
      storage = await uploadLocalFile(state.path, storagePathForLocal(state.path, "assets"));
    }
    await upsertStateSupabase(state.characterId, state.state, {
      ...state,
      storageBucket: storage?.storageBucket || state.storageBucket,
      storagePath: storage?.storagePath || state.storagePath,
      publicUrl: storage?.publicUrl || state.publicUrl,
    });
    migrated.states += 1;
  }

  for (const asset of local.assets) {
    const storage = asset.path && existsSync(safeResolve(asset.path))
      ? await uploadLocalFile(asset.path, storagePathForLocal(asset.path, "assets"))
      : null;
    const contact = asset.contactSheet && existsSync(safeResolve(asset.contactSheet))
      ? await uploadLocalFile(asset.contactSheet, storagePathForLocal(asset.contactSheet, "previews"))
      : null;
    const animated = asset.animatedPreview && existsSync(safeResolve(asset.animatedPreview))
      ? await uploadLocalFile(asset.animatedPreview, storagePathForLocal(asset.animatedPreview, "previews"))
      : null;
    const report = asset.validationReport && existsSync(safeResolve(asset.validationReport))
      ? await uploadLocalFile(asset.validationReport, storagePathForLocal(asset.validationReport, "reports"))
      : null;
    const exported = asset.exportPath && existsSync(safeResolve(asset.exportPath))
      ? await uploadLocalFile(asset.exportPath, storagePathForLocal(asset.exportPath, "exports"))
      : null;

    await upsertAssetSupabase({
      ...asset,
      storageBucket: storage?.storageBucket || asset.storageBucket,
      storagePath: storage?.storagePath || asset.storagePath,
      publicUrl: storage?.publicUrl || asset.publicUrl,
      contactSheet: contact?.storagePath || asset.contactSheet,
      animatedPreview: animated?.storagePath || asset.animatedPreview,
      validationReport: report?.storagePath || asset.validationReport,
      exportPath: exported?.storagePath || asset.exportPath,
    });
    migrated.assets += 1;
  }

  for (const reference of local.references) {
    const storage = reference.path && existsSync(safeResolve(reference.path))
      ? await uploadLocalFile(reference.path, storagePathForLocal(reference.path, "references"))
      : null;
    await addReferenceSupabase({
      ...reference,
      storageBucket: storage?.storageBucket || reference.storageBucket,
      storagePath: storage?.storagePath || reference.storagePath,
      publicUrl: storage?.publicUrl || reference.publicUrl,
    });
    migrated.references += 1;
  }
  for (const item of local.itemIcons || []) {
    const storage = item.path && existsSync(safeResolve(item.path))
      ? await uploadLocalFile(item.path, `item-icons/${packageSlug(item.itemKey)}/icon.png`)
      : null;
    const raw = item.rawPath && existsSync(safeResolve(item.rawPath))
      ? await uploadLocalFile(item.rawPath, `item-icons/${packageSlug(item.itemKey)}/raw.png`)
      : null;
    const report = item.validationReport && existsSync(safeResolve(item.validationReport))
      ? await uploadLocalFile(item.validationReport, `item-icons/${packageSlug(item.itemKey)}/validation.json`)
      : null;
    await upsertItemIconSupabase({
      ...item,
      storageBucket: storage?.storageBucket || item.storageBucket,
      storagePath: storage?.storagePath || item.storagePath,
      publicUrl: storage?.publicUrl || item.publicUrl,
      rawPath: raw?.storagePath || item.rawPath,
      validationReport: report?.storagePath || item.validationReport,
    }, true);
    migrated.itemIcons += 1;
  }

  try {
    for (const skill of local.skillVfx || []) {
      const storage = skill.path && existsSync(safeResolve(skill.path))
        ? await uploadLocalFile(skill.path, `skill-vfx/${packageSlug(skill.skillKey)}/sheet.png`)
        : null;
      const raw = skill.rawPath && existsSync(safeResolve(skill.rawPath))
        ? await uploadLocalFile(skill.rawPath, `skill-vfx/${packageSlug(skill.skillKey)}/raw.png`)
        : null;
      const report = skill.validationReport && existsSync(safeResolve(skill.validationReport))
        ? await uploadLocalFile(skill.validationReport, `skill-vfx/${packageSlug(skill.skillKey)}/validation.json`)
        : null;
      const contactSheet = skill.contactSheet && existsSync(safeResolve(skill.contactSheet))
        ? await uploadLocalFile(skill.contactSheet, `skill-vfx/${packageSlug(skill.skillKey)}/contact.png`)
        : null;
      const animatedPreview = skill.animatedPreview && existsSync(safeResolve(skill.animatedPreview))
        ? await uploadLocalFile(skill.animatedPreview, `skill-vfx/${packageSlug(skill.skillKey)}/preview.gif`)
        : null;
      const runtimeSheet = skill.runtimeSheet && existsSync(safeResolve(skill.runtimeSheet))
        ? await uploadLocalFile(skill.runtimeSheet, `skill-vfx/${packageSlug(skill.skillKey)}/runtime.png`)
        : null;
      await upsertSkillVfxSupabase({
        ...skill,
        storageBucket: storage?.storageBucket || skill.storageBucket,
        storagePath: storage?.storagePath || skill.storagePath,
        publicUrl: storage?.publicUrl || skill.publicUrl,
        rawPath: raw?.storagePath || skill.rawPath,
        validationReport: report?.storagePath || skill.validationReport,
        contactSheet: contactSheet?.storagePath || skill.contactSheet,
        animatedPreview: animatedPreview?.storagePath || skill.animatedPreview,
        runtimeSheet: runtimeSheet?.storagePath || skill.runtimeSheet,
      }, true);
      migrated.skillVfx += 1;
    }
  } catch (error) {
    if (classifySupabaseError(error).status !== "schema_missing") throw error;
  }
  return { migrated: true, ...migrated };
}

async function getSupabaseDashboard() {
  await seedSupabaseFromLocalIfEmpty();
  const characters = assertSupabase(await supabase.from("characters").select("*").order("family").order("first_stage").order("id")).map(hydrateCharacter);
  const stateRows = assertSupabase(await supabase.from("states").select("*").order("character_id").order("state")).map(hydrateState);
  const assetRows = assertSupabase(await supabase.from("assets").select("*").order("updated_at", { ascending: false }).order("id", { ascending: false })).map(hydrateAsset);
  const referenceRows = assertSupabase(await supabase.from("references_gallery").select("*").order("priority", { ascending: false }).order("active", { ascending: false }).order("title")).map(hydrateReference);
  const jobs = assertSupabase(await supabase.from("jobs").select("*").order("id", { ascending: false }).limit(80)).map(hydrateJob);
  const messages = assertSupabase(await supabase.from("messages").select("*").order("id"));
  const itemIconData = await getSupabaseItemIconData();
  const skillVfxData = await getSupabaseSkillVfxData();

  const assets = await Promise.all(assetRows.map(enrichAssetUrls));
  const states = await Promise.all(stateRows.map(enrichStateUrls));
  const references = await Promise.all(referenceRows.map(enrichReferenceUrls));

  return {
    api: {
      imageGenerationEnabled: Boolean(process.env.OPENAI_API_KEY),
      imageModel: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2",
      backend: "supabase",
      supabaseStatus: supabaseStatus(),
      supabaseUrl: SUPABASE_URL,
      storageBucket: SUPABASE_BUCKET,
      storagePublic: SUPABASE_STORAGE_PUBLIC,
      database: "supabase",
    },
    characters,
    states,
    assets,
    references,
    jobs,
    messages,
    ...itemIconData,
    ...skillVfxData,
  };
}

async function getDashboard() {
  if (isSupabaseEnabled()) {
    try {
      const dashboard = await getSupabaseDashboard();
      supabaseFailure = null;
      return dashboard;
    } catch (error) {
      supabaseFailure = classifySupabaseError(error);
      const local = getLocalDashboard();
      return {
        ...local,
        api: {
          ...local.api,
          backend: "sqlite",
          supabaseStatus: supabaseFailure.status,
          supabaseError: supabaseFailure.message,
          supabaseUrl: SUPABASE_URL,
          storageBucket: SUPABASE_BUCKET,
          storagePublic: SUPABASE_STORAGE_PUBLIC,
        },
      };
    }
  }
  return getLocalDashboard();
}

function parseBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 20 * 1024 * 1024) {
        rejectBody(Object.assign(new Error("Request body too large."), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(Object.assign(new Error("Invalid JSON body."), { statusCode: 400 }));
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function sendCsv(res, filename, text) {
  const body = `\uFEFF${text}`;
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendDownload(res, filename, contentType, content) {
  const safeFilename = String(filename || "download.bin").replace(/["\r\n]/g, "");
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${safeFilename}"`,
    "Content-Length": content.length,
    "Cache-Control": "no-store",
  });
  res.end(content);
}

function mimeType(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js") return "text/javascript; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

function serveFile(res, filePath) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    sendText(res, 404, "Not found");
    return;
  }
  const content = readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": mimeType(filePath),
    "Content-Length": content.length,
    "Cache-Control": "no-store",
  });
  res.end(content);
}

function generateIdFromName(name) {
  return String(name || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function createCharacter(body) {
  const id = body.id || generateIdFromName(body.displayName);
  if (!id) throw Object.assign(new Error("Missing character id."), { statusCode: 400 });
  const character = {
    id,
    displayName: body.displayName || id,
    family: body.family || "",
    role: body.role || "melee",
    tier: body.tier || "common",
    firstStage: Number(body.firstStage || 1),
    facing: body.facing || "right",
    masterFrame: body.masterFrame || "256x256",
    runtimeFrame: body.runtimeFrame || "128x128",
    palette: body.palette || {},
    silhouette: body.silhouette || "",
    outfit: body.outfit || "",
    weapon: body.weapon || "",
    approvalStatus: "planned",
    version: 1,
    nextAction: "Criar conceito",
  };
  upsertCharacter(character);
  for (const state of STATE_ORDER) {
    upsertState(id, state, {
      status: state === "concept" ? "planned" : "blocked_until_concept",
      version: 1,
    });
  }
  persistCatalogFromDb();
  return hydrateCharacter(db.prepare("SELECT * FROM characters WHERE id = ?").get(id));
}

function initialStateStatus(state) {
  return state === "concept" ? "planned" : "blocked_until_concept";
}

function ensureInitialStates(characterId) {
  const stamp = now();
  for (const stateName of STATE_ORDER) {
    db.prepare(`
      INSERT OR IGNORE INTO states (character_id, state, status, version, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, ?)
    `).run(characterId, stateName, initialStateStatus(stateName), stamp, stamp);
  }
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\r\n;]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function characterTemplateCsv() {
  const headers = ["Nome", "familia", "funcao", "tier", "estagio", "silhueta", "roupa", "arma"];
  const example = [
    "Goblin Assassino",
    "goblins",
    "melee",
    "common",
    "1",
    "goblin pequeno e agil, corpo magro, orelhas grandes, postura inclinada",
    "capuz de couro marrom, roupas simples rasgadas, bolsas pequenas e faixas",
    "adaga curta na mao direita",
  ];
  return `${headers.join(",")}\r\n${example.map(csvEscape).join(",")}\r\n`;
}

function detectCsvDelimiter(headerLine) {
  const commaCount = (headerLine.match(/,/g) || []).length;
  const semicolonCount = (headerLine.match(/;/g) || []).length;
  return semicolonCount > commaCount ? ";" : ",";
}

function parseCsv(text) {
  const cleanText = String(text || "").replace(/^\uFEFF/, "");
  const firstLine = cleanText.split(/\r?\n/, 1)[0] || "";
  const delimiter = detectCsvDelimiter(firstLine);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < cleanText.length; index += 1) {
    const char = cleanText[index];
    const next = cleanText[index + 1];

    if (char === '"') {
      if (quoted && next === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }

    if (!quoted && char === delimiter) {
      row.push(field);
      field = "";
      continue;
    }

    if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(field);
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
      field = "";
      continue;
    }

    field += char;
  }

  row.push(field);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  return rows;
}

function normalizeHeader(value) {
  return String(value || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function importCharactersFromCsv(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de personagem."), { statusCode: 400 });
  }

  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["nome", "familia", "funcao", "tier", "estagio", "silhueta", "roupa", "arma"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(header));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const getValue = (row, header) => String(row[headerMap.get(header)] ?? "").trim();
  const imported = [];
  const skipped = [];
  const stamp = now();

  db.exec("BEGIN");
  try {
    for (let index = 1; index < rows.length; index += 1) {
      const row = rows[index];
      const displayName = getValue(row, "nome");
      if (!displayName) {
        skipped.push({ row: index + 1, reason: "Nome vazio" });
        continue;
      }

      const id = generateIdFromName(displayName);
      if (!id) {
        skipped.push({ row: index + 1, reason: "Nome sem caracteres validos para ID" });
        continue;
      }

      const existing = db.prepare("SELECT * FROM characters WHERE id = ?").get(id);
      const firstStage = Number.parseInt(getValue(row, "estagio"), 10) || 1;
      const character = {
        id,
        displayName,
        family: getValue(row, "familia"),
        role: getValue(row, "funcao") || "melee",
        tier: getValue(row, "tier") || "common",
        firstStage,
        facing: existing?.facing || "right",
        masterFrame: existing?.master_frame || "256x256",
        runtimeFrame: existing?.runtime_frame || "128x128",
        palette: storedOrCsvPalette(existing, getValue(row, "paleta")),
        silhouette: getValue(row, "silhueta"),
        outfit: getValue(row, "roupa"),
        weapon: getValue(row, "arma"),
        approvalStatus: existing?.approval_status || "planned",
        version: existing?.version || 1,
        nextAction: existing?.next_action || "Criar conceito",
      };

      upsertCharacter(character);
      ensureInitialStates(id);
      imported.push({ row: index + 1, id, displayName, action: existing ? "updated" : "created" });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  persistCatalogFromDb();
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
    importedAt: stamp,
  };
}

function itemIconTemplateCsv() {
  const headers = ["item_key", "nome", "classe", "familia", "slot", "faixa_fase", "efeito", "prompt_visual"];
  const example = [
    "frontier_wood_blade",
    "Espada Fragil de Madeira",
    "warrior",
    "frontier",
    "weapon",
    "1-3",
    "",
    "espada curta feita de madeira rachada, cabo simples e marcas de uso",
  ];
  return `${headers.join(",")}\r\n${example.map(csvEscape).join(",")}\r\n`;
}

function skillVfxTemplateCsv() {
  const headers = ["skill_key", "nome", "classe", "familia", "tipo", "elemento", "alvo", "frames", "fps", "grade", "tamanho_frame", "prompt_visual"];
  const example = [
    "fireball_cast",
    "Bola de Fogo",
    "mage",
    "arcane",
    "projectile",
    "fire",
    "enemy",
    "6",
    "12",
    "3x2",
    "256x256",
    "orbe de fogo laranja e vermelho com núcleo amarelo, faíscas e rastro curto, progressão de carga para lançamento",
  ];
  return `${headers.join(",")}\r\n${example.map(csvEscape).join(",")}\r\n`;
}

function parseDimensionSpec(value, fallback) {
  const match = String(value || fallback).trim().match(/^(\d+)x(\d+)$/i);
  if (!match) return fallback;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? `${width}x${height}` : fallback;
}

function skillVfxConfig(skill) {
  const frameCount = Math.max(1, Number(skill.frameCount || skill.frame_count || skill.frames || SKILL_VFX_DEFAULT_FRAMES));
  const fps = Math.max(1, Number(skill.fps || SKILL_VFX_DEFAULT_FPS));
  const frameSize = parseDimensionSpec(skill.frameSize || skill.frame_size, SKILL_VFX_DEFAULT_FRAME_SIZE);
  const grid = parseDimensionSpec(skill.grid, SKILL_VFX_DEFAULT_GRID);
  const [columns, rows] = grid.split("x").map(Number);
  if (frameCount > columns * rows) {
    throw Object.assign(new Error(`A grade ${grid} nao comporta ${frameCount} frames.`), { statusCode: 400 });
  }
  return { frameCount, fps, frameSize, grid };
}

function normalizeSkillVfxFromCsv(row, headerMap) {
  const value = (name) => String(row[headerMap.get(normalizeHeader(name))] ?? "").trim();
  const name = value("nome");
  const skillKey = value("skill_key") || generateIdFromName(name);
  const raw = {
    skillKey,
    name,
    skillClass: value("classe"),
    family: value("familia"),
    vfxType: value("tipo"),
    element: value("elemento"),
    target: value("alvo"),
    frameCount: Number.parseInt(value("frames"), 10) || SKILL_VFX_DEFAULT_FRAMES,
    fps: Number.parseInt(value("fps"), 10) || SKILL_VFX_DEFAULT_FPS,
    grid: parseDimensionSpec(value("grade"), SKILL_VFX_DEFAULT_GRID),
    frameSize: parseDimensionSpec(value("tamanho_frame"), SKILL_VFX_DEFAULT_FRAME_SIZE),
    visualPrompt: value("prompt_visual"),
  };
  return { ...raw, ...skillVfxConfig(raw) };
}

function upsertSkillVfxLocal(skill, preserveCurrent = false) {
  const existing = db.prepare("SELECT * FROM skill_vfx WHERE skill_key = ?").get(skill.skillKey);
  const current = existing ? hydrateSkillVfx(existing) : null;
  const merged = preserveCurrent && current ? { ...current, ...skill } : skill;
  const config = skillVfxConfig(merged);
  const row = toSkillVfxRow({ ...merged, ...config });
  const stamp = now();
  if (existing) {
    db.prepare(`
      UPDATE skill_vfx
      SET name=?, skill_class=?, family=?, vfx_type=?, element=?, target=?, frame_count=?, fps=?, grid=?, frame_size=?,
          visual_prompt=?, status=?, version=?, path=?, storage_bucket=?, storage_path=?, public_url=?, raw_path=?,
          validation_report=?, contact_sheet=?, animated_preview=?, runtime_sheet=?, notes=?, updated_at=?
      WHERE skill_key=?
    `).run(
      row.name, row.skill_class, row.family, row.vfx_type, row.element, row.target, row.frame_count, row.fps, row.grid, row.frame_size,
      row.visual_prompt, row.status, row.version, row.path, row.storage_bucket, row.storage_path, row.public_url, row.raw_path,
      row.validation_report, row.contact_sheet, row.animated_preview, row.runtime_sheet, row.notes, stamp, row.skill_key,
    );
  } else {
    db.prepare(`
      INSERT INTO skill_vfx (
        skill_key, name, skill_class, family, vfx_type, element, target, frame_count, fps, grid, frame_size, visual_prompt,
        status, version, path, storage_bucket, storage_path, public_url, raw_path, validation_report, contact_sheet,
        animated_preview, runtime_sheet, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.skill_key, row.name, row.skill_class, row.family, row.vfx_type, row.element, row.target, row.frame_count, row.fps, row.grid, row.frame_size, row.visual_prompt,
      row.status, row.version, row.path, row.storage_bucket, row.storage_path, row.public_url, row.raw_path, row.validation_report, row.contact_sheet,
      row.animated_preview, row.runtime_sheet, row.notes, stamp, stamp,
    );
  }
  return hydrateSkillVfx(db.prepare("SELECT * FROM skill_vfx WHERE skill_key = ?").get(row.skill_key));
}

function updateSkillVfxLocal(skillKey, changes) {
  const current = db.prepare("SELECT * FROM skill_vfx WHERE skill_key = ?").get(skillKey);
  if (!current) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  return upsertSkillVfxLocal({ ...hydrateSkillVfx(current), ...changes }, false);
}

function insertSkillVfxJobLocal(job) {
  const row = toSkillVfxJobRow(job);
  return Number(db.prepare(`
    INSERT INTO skill_vfx_jobs (
      skill_key, status, instruction, prompt, source_skill_key, output_path, raw_output_path,
      validation_report, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.skill_key, row.status, row.instruction, row.prompt, row.source_skill_key, row.output_path,
    row.raw_output_path, row.validation_report, row.error, now(), now(),
  ).lastInsertRowid);
}

function updateSkillVfxJobLocal(id, changes) {
  const current = db.prepare("SELECT * FROM skill_vfx_jobs WHERE id = ?").get(id);
  if (!current) throw Object.assign(new Error("Skill VFX job not found."), { statusCode: 404 });
  const row = toSkillVfxJobRow({ ...hydrateSkillVfxJob(current), ...changes });
  db.prepare(`
    UPDATE skill_vfx_jobs
    SET status=?, instruction=?, prompt=?, source_skill_key=?, output_path=?, raw_output_path=?, validation_report=?, error=?, updated_at=?
    WHERE id=?
  `).run(
    row.status, row.instruction, row.prompt, row.source_skill_key, row.output_path, row.raw_output_path,
    row.validation_report, row.error, now(), id,
  );
}

function importSkillVfxFromCsv(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de VFX."), { statusCode: 400 });
  }
  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["skill_key", "nome", "classe", "familia", "tipo", "elemento", "alvo", "prompt_visual"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(normalizeHeader(header)));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV de VFX sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const imported = [];
  const skipped = [];
  db.exec("BEGIN");
  try {
    for (let index = 1; index < rows.length; index += 1) {
      try {
        const skill = normalizeSkillVfxFromCsv(rows[index], headerMap);
        if (!skill.skillKey || !skill.name) {
          skipped.push({ row: index + 1, reason: "skill_key ou nome vazio" });
          continue;
        }
        const existing = db.prepare("SELECT skill_key FROM skill_vfx WHERE skill_key = ?").get(skill.skillKey);
        upsertSkillVfxLocal(skill, true);
        imported.push({ row: index + 1, skillKey: skill.skillKey, name: skill.name, action: existing ? "updated" : "created" });
      } catch (error) {
        skipped.push({ row: index + 1, reason: error.message });
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
  };
}

function normalizeItemIconFromCsv(row, headerMap) {
  const value = (name) => String(row[headerMap.get(normalizeHeader(name))] ?? "").trim();
  return {
    itemKey: value("item_key"),
    name: value("nome"),
    itemClass: value("classe"),
    family: value("familia"),
    slot: value("slot"),
    phaseRange: value("faixa_fase"),
    effect: value("efeito"),
    visualPrompt: value("prompt_visual"),
  };
}

function upsertItemIconLocal(item, preserveCurrent = false) {
  const existing = db.prepare("SELECT * FROM item_icons WHERE item_key = ?").get(item.itemKey);
  const current = existing ? hydrateItemIcon(existing) : null;
  const merged = preserveCurrent && current ? { ...current, ...item } : item;
  const row = toItemIconRow(merged);
  const stamp = now();
  if (existing) {
    db.prepare(`
      UPDATE item_icons
      SET name=?, item_class=?, family=?, slot=?, phase_range=?, effect=?, visual_prompt=?, status=?, version=?,
          path=?, storage_bucket=?, storage_path=?, public_url=?, raw_path=?, validation_report=?, notes=?, updated_at=?
      WHERE item_key=?
    `).run(
      row.name, row.item_class, row.family, row.slot, row.phase_range, row.effect, row.visual_prompt, row.status, row.version,
      row.path, row.storage_bucket, row.storage_path, row.public_url, row.raw_path, row.validation_report, row.notes, stamp, row.item_key,
    );
  } else {
    db.prepare(`
      INSERT INTO item_icons (
        item_key, name, item_class, family, slot, phase_range, effect, visual_prompt, status, version,
        path, storage_bucket, storage_path, public_url, raw_path, validation_report, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.item_key, row.name, row.item_class, row.family, row.slot, row.phase_range, row.effect, row.visual_prompt, row.status, row.version,
      row.path, row.storage_bucket, row.storage_path, row.public_url, row.raw_path, row.validation_report, row.notes, stamp, stamp,
    );
  }
  return hydrateItemIcon(db.prepare("SELECT * FROM item_icons WHERE item_key = ?").get(row.item_key));
}

function updateItemIconLocal(itemKey, changes) {
  const current = db.prepare("SELECT * FROM item_icons WHERE item_key = ?").get(itemKey);
  if (!current) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  return upsertItemIconLocal({ ...hydrateItemIcon(current), ...changes }, false);
}

function insertItemIconJobLocal(job) {
  const row = toItemIconJobRow(job);
  return Number(db.prepare(`
    INSERT INTO item_icon_jobs (
      item_key, status, instruction, prompt, source_item_key, output_path, raw_output_path,
      validation_report, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.item_key, row.status, row.instruction, row.prompt, row.source_item_key, row.output_path,
    row.raw_output_path, row.validation_report, row.error, now(), now(),
  ).lastInsertRowid);
}

function updateItemIconJobLocal(id, changes) {
  const current = db.prepare("SELECT * FROM item_icon_jobs WHERE id = ?").get(id);
  if (!current) throw Object.assign(new Error("Item icon job not found."), { statusCode: 404 });
  const row = toItemIconJobRow({ ...hydrateItemIconJob(current), ...changes });
  db.prepare(`
    UPDATE item_icon_jobs
    SET status=?, instruction=?, prompt=?, source_item_key=?, output_path=?, raw_output_path=?, validation_report=?, error=?, updated_at=?
    WHERE id=?
  `).run(
    row.status, row.instruction, row.prompt, row.source_item_key, row.output_path, row.raw_output_path,
    row.validation_report, row.error, now(), id,
  );
}

function importItemIconsFromCsv(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de item."), { statusCode: 400 });
  }
  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["item_key", "nome", "classe", "familia", "slot", "faixa_fase", "efeito", "prompt_visual"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(normalizeHeader(header)));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV de icones sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const imported = [];
  const skipped = [];
  db.exec("BEGIN");
  try {
    for (let index = 1; index < rows.length; index += 1) {
      const item = normalizeItemIconFromCsv(rows[index], headerMap);
      if (!item.itemKey || !item.name) {
        skipped.push({ row: index + 1, reason: "item_key ou nome vazio" });
        continue;
      }
      const existing = db.prepare("SELECT item_key FROM item_icons WHERE item_key = ?").get(item.itemKey);
      upsertItemIconLocal(item, true);
      imported.push({ row: index + 1, itemKey: item.itemKey, name: item.name, action: existing ? "updated" : "created" });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
  };
}

function hydrateItemIcon(row) {
  return {
    itemKey: row.item_key,
    name: row.name,
    itemClass: row.item_class || "",
    family: row.family || "",
    slot: row.slot || "",
    phaseRange: row.phase_range || "",
    effect: row.effect || "",
    visualPrompt: row.visual_prompt || "",
    status: row.status || "planned",
    version: Number(row.version || 1),
    path: row.path || null,
    storageBucket: row.storage_bucket || null,
    storagePath: row.storage_path || null,
    publicUrl: row.public_url || null,
    rawPath: row.raw_path || null,
    validationReport: row.validation_report || null,
    notes: row.notes || "",
    iconUrl: row.public_url || null,
    validationReportUrl: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateItemIconJob(row) {
  return {
    id: row.id,
    itemKey: row.item_key,
    status: row.status,
    instruction: row.instruction,
    prompt: row.prompt,
    sourceItemKey: row.source_item_key || null,
    outputPath: row.output_path || null,
    rawOutputPath: row.raw_output_path || null,
    validationReport: row.validation_report || null,
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function existingLocalPath(path) {
  if (!path) return null;
  try {
    const full = safeResolve(path);
    return existsSync(full) && statSync(full).isFile() ? relPath(full) : null;
  } catch {
    return null;
  }
}

function packageSlug(value, fallback = "character") {
  return generateIdFromName(value) || String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    || fallback;
}

async function getSupabaseSkillVfxData() {
  try {
    const skillRows = assertSupabase(await supabase.from("skill_vfx").select("*").order("family").order("skill_class").order("skill_key"));
    const jobRows = assertSupabase(await supabase.from("skill_vfx_jobs").select("*").order("id", { ascending: false }).limit(120));
    return {
      skillVfx: await Promise.all(skillRows.map((row) => enrichSkillVfxUrls(hydrateSkillVfx(row)))),
      skillVfxJobs: jobRows.map(hydrateSkillVfxJob),
      skillVfxStatus: "ready",
    };
  } catch (error) {
    const classified = classifySupabaseError(error);
    if (classified.status === "schema_missing") {
      return { skillVfx: [], skillVfxJobs: [], skillVfxStatus: "schema_missing" };
    }
    throw error;
  }
}

const ITEM_ICON_CSV_COLUMNS = [
  "item_key",
  "nome",
  "classe",
  "familia",
  "slot",
  "faixa_fase",
  "efeito",
  "prompt_visual",
  "status",
  "version",
  "icon_file",
  "validation_report_file",
];

function uniqueItemIconSlug(itemKey, index, usedSlugs) {
  const base = packageSlug(itemKey, `item-${index}`);
  let slug = base;
  let suffix = 2;
  while (usedSlugs.has(slug)) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  usedSlugs.add(slug);
  return slug;
}

function itemIconExportMetadata(item) {
  return {
    itemKey: item.itemKey,
    name: item.name,
    itemClass: item.itemClass,
    family: item.family,
    slot: item.slot,
    phaseRange: item.phaseRange,
    effect: item.effect,
    visualPrompt: item.visualPrompt,
    status: item.status,
    version: item.version,
    notes: item.notes,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function importSkillVfxFromCsvSupabase(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de VFX."), { statusCode: 400 });
  }
  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["skill_key", "nome", "classe", "familia", "tipo", "elemento", "alvo", "prompt_visual"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(normalizeHeader(header)));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV de VFX sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const imported = [];
  const skipped = [];
  for (let index = 1; index < rows.length; index += 1) {
    const skill = normalizeSkillVfxFromCsv(rows[index], headerMap);
    if (!skill.skillKey || !skill.name) {
      skipped.push({ row: index + 1, reason: "skill_key ou nome vazio" });
      continue;
    }
    const existing = assertSupabase(await supabase.from("skill_vfx").select("skill_key").eq("skill_key", skill.skillKey).maybeSingle());
    await upsertSkillVfxSupabase(skill, true);
    imported.push({ row: index + 1, skillKey: skill.skillKey, name: skill.name, action: existing ? "updated" : "created" });
  }
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
  };
}

async function enrichSkillVfxUrls(skill) {
  const bucket = skill.storageBucket || SUPABASE_BUCKET;
  const url = skill.publicUrl || await signedStorageUrl(bucket, skill.storagePath);
  return {
    ...skill,
    url,
    vfxUrl: url,
    contactSheetUrl: await signedStorageUrl(bucket, skill.contactSheet),
    animatedPreviewUrl: await signedStorageUrl(bucket, skill.animatedPreview),
    runtimeSheetUrl: await signedStorageUrl(bucket, skill.runtimeSheet),
    validationReportUrl: await signedStorageUrl(bucket, skill.validationReport),
  };
}

function hydrateSkillVfx(row) {
  return {
    skillKey: row.skill_key,
    name: row.name,
    skillClass: row.skill_class || "",
    family: row.family || "",
    vfxType: row.vfx_type || "",
    element: row.element || "",
    target: row.target || "",
    frameCount: Number(row.frame_count || SKILL_VFX_DEFAULT_FRAMES),
    fps: Number(row.fps || SKILL_VFX_DEFAULT_FPS),
    grid: row.grid || SKILL_VFX_DEFAULT_GRID,
    frameSize: row.frame_size || SKILL_VFX_DEFAULT_FRAME_SIZE,
    visualPrompt: row.visual_prompt || "",
    status: row.status || "planned",
    version: Number(row.version || 1),
    path: row.path || null,
    storageBucket: row.storage_bucket || null,
    storagePath: row.storage_path || null,
    publicUrl: row.public_url || null,
    rawPath: row.raw_path || null,
    validationReport: row.validation_report || null,
    contactSheet: row.contact_sheet || null,
    animatedPreview: row.animated_preview || null,
    runtimeSheet: row.runtime_sheet || null,
    notes: row.notes || "",
    vfxUrl: row.public_url || null,
    validationReportUrl: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateSkillVfxJob(row) {
  return {
    id: row.id,
    skillKey: row.skill_key,
    status: row.status,
    instruction: row.instruction,
    prompt: row.prompt,
    sourceSkillKey: row.source_skill_key || null,
    outputPath: row.output_path || null,
    rawOutputPath: row.raw_output_path || null,
    validationReport: row.validation_report || null,
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSkillVfxRow(skill) {
  return {
    skill_key: skill.skillKey || skill.skill_key,
    name: skill.name || skill.nome || skill.skillKey || skill.skill_key,
    skill_class: skill.skillClass || skill.skill_class || skill.classe || "",
    family: skill.family || skill.familia || "",
    vfx_type: skill.vfxType || skill.vfx_type || skill.tipo || "",
    element: skill.element || skill.elemento || "",
    target: skill.target || skill.alvo || "",
    frame_count: Math.max(1, Number(skill.frameCount || skill.frame_count || skill.frames || SKILL_VFX_DEFAULT_FRAMES)),
    fps: Math.max(1, Number(skill.fps || SKILL_VFX_DEFAULT_FPS)),
    grid: skill.grid || SKILL_VFX_DEFAULT_GRID,
    frame_size: skill.frameSize || skill.frame_size || SKILL_VFX_DEFAULT_FRAME_SIZE,
    visual_prompt: skill.visualPrompt || skill.visual_prompt || skill.promptVisual || skill.prompt_visual || "",
    status: skill.status || "planned",
    version: Number(skill.version || 1),
    path: skill.path || null,
    storage_bucket: skill.storageBucket || skill.storage_bucket || null,
    storage_path: skill.storagePath || skill.storage_path || null,
    public_url: skill.publicUrl || skill.public_url || null,
    raw_path: skill.rawPath || skill.raw_path || null,
    validation_report: skill.validationReport || skill.validation_report || null,
    contact_sheet: skill.contactSheet || skill.contact_sheet || null,
    animated_preview: skill.animatedPreview || skill.animated_preview || null,
    runtime_sheet: skill.runtimeSheet || skill.runtime_sheet || null,
    notes: skill.notes || "",
    updated_at: now(),
  };
}

function toSkillVfxJobRow(job) {
  return {
    skill_key: job.skillKey || job.skill_key,
    status: job.status || "queued",
    instruction: job.instruction || "",
    prompt: job.prompt || "",
    source_skill_key: job.sourceSkillKey || job.source_skill_key || null,
    output_path: job.outputPath || job.output_path || null,
    raw_output_path: job.rawOutputPath || job.raw_output_path || null,
    validation_report: job.validationReport || job.validation_report || null,
    error: job.error || null,
    updated_at: now(),
  };
}

async function getItemIconExportRecords() {
  if (shouldUseSupabase()) {
    await seedSupabaseFromLocalIfEmpty();
    const rows = assertSupabase(await supabase.from("item_icons").select("*").order("family").order("item_class").order("item_key"));
    return { backend: "supabase", items: rows.map(hydrateItemIcon) };
  }
  return {
    backend: "sqlite",
    items: db.prepare("SELECT * FROM item_icons ORDER BY family, item_class, item_key").all().map(hydrateItemIcon),
  };
}

async function localPathForItemIconValidationReport(item) {
  const localPath = existingLocalPath(item.validationReport);
  if (localPath || !item.validationReport || !shouldUseSupabase()) return localPath;
  try {
    return await downloadStorageFile(
      item.storageBucket || SUPABASE_BUCKET,
      item.validationReport,
      storageCachePath(`item-icons-${item.itemKey}`, item.validationReport),
    );
  } catch {
    return null;
  }
}

async function buildItemIconExportSpec() {
  const { backend, items } = await getItemIconExportRecords();
  const usedSlugs = new Set();
  const exportItems = [];

  for (const [index, item] of items.entries()) {
    const slug = uniqueItemIconSlug(item.itemKey, index + 1, usedSlugs);
    const iconLocalPath = backend === "supabase"
      ? await localPathForRemoteItemIcon(item)
      : existingLocalPath(item.path);
    const validationReportLocalPath = await localPathForItemIconValidationReport(item);
    const metadata = itemIconExportMetadata(item);
    exportItems.push({
      ...metadata,
      icon: iconLocalPath
        ? {
          file: `icons/${slug}.png`,
          downloadPath: `/api/item-icons/${encodeURIComponent(item.itemKey)}/download`,
        }
        : null,
      validationReport: validationReportLocalPath
        ? { file: `validation/${slug}.json` }
        : null,
      localPath: iconLocalPath,
      validationReportLocalPath,
    });
  }

  return {
    schemaVersion: 1,
    packageType: "dream-path-item-icons",
    exportedAt: now(),
    backend,
    iconFormat: {
      width: 512,
      height: 512,
      format: "png",
      background: "transparent",
    },
    csvColumns: ITEM_ICON_CSV_COLUMNS,
    items: exportItems,
    missingItems: exportItems
      .filter((item) => !item.icon)
      .map((item) => ({ itemKey: item.itemKey, name: item.name, status: item.status })),
  };
}

function publicItemIconExportManifest(spec) {
  return {
    schemaVersion: spec.schemaVersion,
    packageType: spec.packageType,
    exportedAt: spec.exportedAt,
    backend: spec.backend,
    iconFormat: spec.iconFormat,
    csvColumns: spec.csvColumns,
    package: {
      zipPath: "/api/item-icons/export.zip",
      manifestPath: "/api/item-icons/export-manifest",
      iconsPath: "/api/item-icons/{itemKey}/download",
      iconsFolder: "icons",
    },
    items: spec.items.map(({ localPath, validationReportLocalPath, ...item }) => ({
      ...item,
      icon: item.icon
        ? { ...item.icon, downloadUrl: item.icon.downloadPath }
        : null,
    })),
    missingItems: spec.missingItems,
  };
}

async function createItemIconExportPackage() {
  const spec = await buildItemIconExportSpec();
  const exportDir = join(".cache", "exports", "item-icons");
  const specPath = join(exportDir, "package-spec.json");
  const outputPath = join(exportDir, "dream-path-item-icons.zip");
  writeJson(safeResolve(specPath), spec);

  const result = runPython([
    "art-pipeline/tools/export_item_icons_package.py",
    "--spec",
    specPath,
    "--output",
    outputPath,
  ]);
  if (result.code !== 0) {
    throw Object.assign(
      new Error(`Falha ao montar pacote de icones: ${result.stderr || result.stdout}`),
      { statusCode: 500 },
    );
  }

  return {
    spec,
    outputPath,
    filename: "dream-path-item-icons.zip",
  };
}

async function itemIconFileForDownload(itemKey) {
  const item = shouldUseSupabase()
    ? await remoteItemIconRecord(itemKey)
    : localItemIconRecord(itemKey);
  if (!item) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  const localPath = shouldUseSupabase()
    ? await localPathForRemoteItemIcon(item)
    : existingLocalPath(item.path);
  if (!localPath) throw Object.assign(new Error("Arquivo do icone nao encontrado."), { statusCode: 404 });
  return { item, localPath };
}

function storageCachePath(characterId, storagePath) {
  const clean = String(storagePath || "file")
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => part.replace(/[^a-zA-Z0-9._-]/g, "_"))
    .join("/");
  return join(".cache", "exports", packageSlug(characterId), "storage", clean || "file");
}

async function resolveLocalExportResource({ localPath }) {
  return existingLocalPath(localPath);
}

async function resolveSupabaseExportResource(characterId, { localPath, storageBucket, storagePath }) {
  const fallback = existingLocalPath(localPath);
  if (!storagePath) return fallback;
  try {
    return await downloadStorageFile(
      storageBucket || SUPABASE_BUCKET,
      storagePath,
      storageCachePath(characterId, storagePath),
    );
  } catch {
    return fallback;
  }
}

function stateAssetFallback(state) {
  if (!state || !(state.path || state.storagePath)) return null;
  return {
    id: null,
    characterId: state.characterId,
    state: state.state,
    path: state.path,
    storageBucket: state.storageBucket,
    storagePath: state.storagePath,
    publicUrl: state.publicUrl,
    kind: "state",
    status: state.status,
    frameCount: state.frames,
    fps: state.fps,
    validationReport: state.validationReport,
    contactSheet: state.contactSheet,
    animatedPreview: state.animatedPreview,
    exportPath: null,
    notes: state.notes,
  };
}

async function buildCharacterExportSpecFromRecords({
  backend,
  include,
  character,
  states,
  assets,
  references,
  resolveResource,
}) {
  const statesByName = new Map(states.map((item) => [item.state, item]));
  const exportStates = [];
  const missingStates = [];

  for (const stateName of STATE_ORDER) {
    const spec = stateSpec(stateName);
    const state = statesByName.get(stateName) || null;
    const stateAssets = assets.filter((asset) => asset.state === stateName);
    let selectedAsset = state?.status === "approved"
      ? stateAssets.find((asset) => asset.status === "approved") || null
      : null;
    if (!selectedAsset && include === "all") selectedAsset = stateAssets[0] || null;
    if (!selectedAsset && state?.status === "approved") selectedAsset = stateAssetFallback(state);

    if (!selectedAsset) {
      missingStates.push({ state: stateName, reason: "sem asset aprovado" });
      continue;
    }
    if (include !== "all" && selectedAsset.status !== "approved" && state?.status !== "approved") {
      missingStates.push({ state: stateName, reason: `status ${selectedAsset.status || state?.status || "desconhecido"}` });
      continue;
    }

    const bucket = selectedAsset.storageBucket || state?.storageBucket || SUPABASE_BUCKET;
    const masterLocalPath = await resolveResource({
      localPath: selectedAsset.path || state?.path,
      storageBucket: bucket,
      storagePath: selectedAsset.storagePath || state?.storagePath,
    });

    if (!masterLocalPath) {
      missingStates.push({ state: stateName, reason: "arquivo principal indisponivel" });
      continue;
    }

    const runtimeLocalPath = await resolveResource({
      localPath: selectedAsset.exportPath,
      storageBucket: bucket,
      storagePath: selectedAsset.exportPath,
    });
    const contactSheetLocalPath = await resolveResource({
      localPath: selectedAsset.contactSheet || state?.contactSheet,
      storageBucket: bucket,
      storagePath: selectedAsset.contactSheet || state?.contactSheet,
    });
    const animatedPreviewLocalPath = await resolveResource({
      localPath: selectedAsset.animatedPreview || state?.animatedPreview,
      storageBucket: bucket,
      storagePath: selectedAsset.animatedPreview || state?.animatedPreview,
    });
    const validationReportLocalPath = await resolveResource({
      localPath: selectedAsset.validationReport || state?.validationReport,
      storageBucket: bucket,
      storagePath: selectedAsset.validationReport || state?.validationReport,
    });

    exportStates.push({
      state: stateName,
      status: state?.status || selectedAsset.status,
      assetId: selectedAsset.id,
      assetStatus: selectedAsset.status,
      kind: selectedAsset.kind || "source",
      expectedFrames: spec.frames,
      frameCount: Number(selectedAsset.frameCount || state?.frames || spec.frames),
      fps: Number(selectedAsset.fps || state?.fps || spec.fps),
      masterFrame: character.masterFrame,
      runtimeFrame: character.runtimeFrame,
      sourcePath: selectedAsset.path || state?.path || null,
      storage: {
        bucket,
        storagePath: selectedAsset.storagePath || state?.storagePath || null,
        exportPath: selectedAsset.exportPath || null,
        contactSheet: selectedAsset.contactSheet || state?.contactSheet || null,
        animatedPreview: selectedAsset.animatedPreview || state?.animatedPreview || null,
        validationReport: selectedAsset.validationReport || state?.validationReport || null,
      },
      masterLocalPath,
      runtimeLocalPath,
      contactSheetLocalPath,
      animatedPreviewLocalPath,
      validationReportLocalPath,
    });
  }

  if (!exportStates.length) {
    throw Object.assign(
      new Error("Nenhum asset aprovado encontrado para exportar. Aprove ao menos um estado antes de baixar o pacote."),
      { statusCode: 400 },
    );
  }

  const exportReferences = [];
  for (const reference of references.filter((item) => item.active)) {
    const localPath = await resolveResource({
      localPath: reference.path,
      storageBucket: reference.storageBucket || SUPABASE_BUCKET,
      storagePath: reference.storagePath,
    });
    exportReferences.push({
      id: reference.id,
      characterId: reference.characterId,
      title: reference.title,
      kind: reference.kind,
      priority: reference.priority,
      classification: reference.classification,
      active: reference.active,
      sourcePath: reference.path || null,
      storage: {
        bucket: reference.storageBucket || SUPABASE_BUCKET,
        storagePath: reference.storagePath || null,
      },
      localPath,
    });
  }

  return {
    schemaVersion: 1,
    exportedAt: now(),
    backend,
    include,
    supabase: backend === "supabase"
      ? {
        url: SUPABASE_URL,
        bucket: SUPABASE_BUCKET,
        storagePublic: SUPABASE_STORAGE_PUBLIC,
      }
      : null,
    character,
    runtimeFolder: packageSlug(character.id),
    states: exportStates,
    missingStates,
    references: exportReferences,
  };
}

function publicExportManifest(spec) {
  const runtimeFolder = spec.runtimeFolder || packageSlug(spec.character.id);
  const runtimeAssets = {
    folder: runtimeFolder,
    frameSize: spec.character.runtimeFrame || "128x128",
    states: spec.states.map((item) => {
      const stateName = packageSlug(item.state, "state");
      const frameCount = Number(item.frameCount || item.expectedFrames || 0);
      return {
        state: stateName,
        sheet: `${runtimeFolder}/${stateName}.png`,
        frames: Array.from({ length: frameCount }, (_, index) => (
          `${runtimeFolder}/frames/${stateName}/frame-${String(index + 1).padStart(3, "0")}.png`
        )),
        frameCount,
        fps: Number(item.fps || 0),
      };
    }),
  };
  return {
    ...spec,
    package: {
      zipUrl: `/api/characters/${encodeURIComponent(spec.character.id)}/export.zip${spec.include === "all" ? "?include=all" : ""}`,
      zipManifest: "manifest.json",
      statesFolder: "states",
      referencesFolder: "references",
      runtimeFolder,
      runtimeAssets,
    },
    states: spec.states.map((item) => {
      const {
        sourcePath,
        masterLocalPath,
        runtimeLocalPath,
        contactSheetLocalPath,
        animatedPreviewLocalPath,
        validationReportLocalPath,
        ...publicState
      } = item;
      return publicState;
    }),
    references: spec.references.map((item) => {
      const { localPath, sourcePath, ...publicReference } = item;
      return publicReference;
    }),
  };
}

async function buildCharacterExportSpec(characterId, include = "approved") {
  if (shouldUseSupabase()) {
    await seedSupabaseFromLocalIfEmpty();
    const characterRow = assertSupabase(await supabase.from("characters").select("*").eq("id", characterId).maybeSingle());
    if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
    const states = assertSupabase(await supabase.from("states").select("*").eq("character_id", characterId)).map(hydrateState);
    const assets = assertSupabase(
      await supabase.from("assets")
        .select("*")
        .eq("character_id", characterId)
        .order("updated_at", { ascending: false })
        .order("id", { ascending: false }),
    ).map(hydrateAsset);
    const references = assertSupabase(
      await supabase.from("references_gallery")
        .select("*")
        .eq("active", true)
        .order("priority", { ascending: false })
        .order("title"),
    )
      .map(hydrateReference)
      .filter((reference) => !reference.characterId || reference.characterId === characterId);

    return buildCharacterExportSpecFromRecords({
      backend: "supabase",
      include,
      character: hydrateCharacter(characterRow),
      states,
      assets,
      references,
      resolveResource: (resource) => resolveSupabaseExportResource(characterId, resource),
    });
  }

  const characterRow = db.prepare("SELECT * FROM characters WHERE id = ?").get(characterId);
  if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const states = db.prepare("SELECT * FROM states WHERE character_id = ?").all(characterId).map(hydrateState);
  const assets = db.prepare("SELECT * FROM assets WHERE character_id = ? ORDER BY updated_at DESC, id DESC").all(characterId).map(hydrateAsset);
  const references = db.prepare(`
    SELECT * FROM references_gallery
    WHERE active = 1 AND (character_id IS NULL OR character_id = ?)
    ORDER BY priority DESC, title
  `).all(characterId).map(hydrateReference);

  return buildCharacterExportSpecFromRecords({
    backend: "sqlite",
    include,
    character: hydrateCharacter(characterRow),
    states,
    assets,
    references,
    resolveResource: resolveLocalExportResource,
  });
}

async function createCharacterExportPackage(characterId, include = "approved") {
  const spec = await buildCharacterExportSpec(characterId, include);
  const slug = packageSlug(spec.character.id);
  const exportDir = join(".cache", "exports", slug);
  const specPath = join(exportDir, "package-spec.json");
  const outputPath = join(exportDir, `${slug}-sprite-package.zip`);
  writeJson(safeResolve(specPath), spec);

  const result = runPython([
    "art-pipeline/tools/export_sprite_package.py",
    "--spec",
    specPath,
    "--output",
    outputPath,
  ]);
  if (result.code !== 0) {
    throw Object.assign(
      new Error(`Falha ao montar pacote de sprites: ${result.stderr || result.stdout}`),
      { statusCode: 500 },
    );
  }

  return {
    spec,
    outputPath,
    filename: `${slug}-sprite-package.zip`,
  };
}

function sendCharacterToReferences(characterId) {
  const characterRow = db.prepare("SELECT * FROM characters WHERE id = ?").get(characterId);
  if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(characterRow);
  const acceptedStatuses = new Set(["approved", "technical_pass_pending_visual_approval"]);
  const approvedStates = new Set(
    db.prepare("SELECT state FROM states WHERE character_id = ? AND status = 'approved'")
      .all(characterId)
      .map((row) => row.state),
  );
  const assets = db.prepare("SELECT * FROM assets WHERE character_id = ? ORDER BY state, id").all(characterId)
    .map(hydrateAsset)
    .filter((asset) => approvedStates.has(asset.state)
      && acceptedStatuses.has(asset.status)
      && asset.path
      && existsSync(safeResolve(asset.path)));

  if (!assets.length) {
    throw Object.assign(
      new Error("Nenhum asset aprovado ou tecnicamente valido encontrado para enviar como referencia."),
      { statusCode: 400 },
    );
  }

  const rows = [];
  for (const asset of assets) {
    const existed = db.prepare("SELECT id FROM references_gallery WHERE path = ?").get(asset.path);
    const classification = [
      "style reference",
      "palette reference",
      "proportion reference",
      "framing reference",
    ];
    if ((asset.frameCount || 0) > 1) classification.push("animation reference");

    const referenceId = addReference({
      characterId: null,
      title: `${character.displayName} - ${asset.state}`,
      path: asset.path,
      kind: "style reference",
      priority: "auxiliary",
      classification,
      notes: `Referencia global criada a partir do personagem ${character.displayName} (${character.id}), estado ${asset.state}, asset #${asset.id}, status ${asset.status}. Usar para estilo/paleta/proporcao; nao usar como identidade de outros personagens.`,
      active: true,
    });
    rows.push({
      id: referenceId,
      path: asset.path,
      state: asset.state,
      action: existed ? "updated" : "created",
    });
  }

  persistCatalogFromDb();
  return {
    characterId: character.id,
    displayName: character.displayName,
    exported: rows.length,
    created: rows.filter((row) => row.action === "created").length,
    updated: rows.filter((row) => row.action === "updated").length,
    references: rows,
  };
}

function updateCharacter(id, body) {
  const existing = db.prepare("SELECT * FROM characters WHERE id = ?").get(id);
  if (!existing) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const updated = {
    ...hydrateCharacter(existing),
    ...body,
    id,
  };
  upsertCharacter(updated);
  persistCatalogFromDb();
  return hydrateCharacter(db.prepare("SELECT * FROM characters WHERE id = ?").get(id));
}

function deleteCharacter(id) {
  const existing = db.prepare("SELECT * FROM characters WHERE id = ?").get(id);
  if (!existing) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(existing);
  const deletedAssets = db.prepare("SELECT COUNT(*) AS count FROM assets WHERE character_id = ?").get(id).count;
  const deletedStates = db.prepare("SELECT COUNT(*) AS count FROM states WHERE character_id = ?").get(id).count;
  const deletedJobs = db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE character_id = ?").get(id).count;

  db.exec("BEGIN");
  try {
    db.prepare("UPDATE references_gallery SET character_id = NULL, updated_at = ? WHERE character_id = ?")
      .run(now(), id);
    db.prepare("DELETE FROM characters WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  persistCatalogFromDb();
  return {
    id,
    displayName: character.displayName,
    deletedStates,
    deletedAssets,
    deletedJobs,
    referencesPreserved: true,
  };
}

function updateReference(id, body) {
  const existing = db.prepare("SELECT * FROM references_gallery WHERE id = ?").get(id);
  if (!existing) throw Object.assign(new Error("Reference not found."), { statusCode: 404 });
  const reference = hydrateReference(existing);
  db.prepare(`
    UPDATE references_gallery
    SET title=?, kind=?, priority=?, classification_json=?, notes=?, active=?, updated_at=?
    WHERE id=?
  `).run(
    body.title ?? reference.title,
    body.kind ?? reference.kind,
    body.priority ?? reference.priority,
    JSON.stringify(body.classification ?? reference.classification),
    body.notes ?? reference.notes,
    typeof body.active === "boolean" ? (body.active ? 1 : 0) : (reference.active ? 1 : 0),
    now(),
    id,
  );
  return hydrateReference(db.prepare("SELECT * FROM references_gallery WHERE id = ?").get(id));
}

function createReference(body) {
  let path = body.path || null;
  if (path) {
    const full = safeResolve(path);
    if (!existsSync(full)) throw Object.assign(new Error("Reference path does not exist."), { statusCode: 400 });
    path = relPath(full);
  }
  const id = addReference({
    characterId: body.characterId || null,
    title: body.title || (path ? path.split("/").at(-1) : "Reference"),
    path,
    kind: body.kind || "style reference",
    priority: body.priority || "auxiliary",
    classification: body.classification || [body.kind || "style reference"],
    notes: body.notes || "",
    active: body.active !== false,
  });
  return hydrateReference(db.prepare("SELECT * FROM references_gallery WHERE id = ?").get(id));
}

async function createCharacterSupabase(body) {
  const id = body.id || generateIdFromName(body.displayName);
  if (!id) throw Object.assign(new Error("Missing character id."), { statusCode: 400 });
  const character = await upsertCharacterSupabase({
    id,
    displayName: body.displayName || id,
    family: body.family || "",
    role: body.role || "melee",
    tier: body.tier || "common",
    firstStage: Number(body.firstStage || 1),
    facing: body.facing || "right",
    masterFrame: body.masterFrame || "256x256",
    runtimeFrame: body.runtimeFrame || "128x128",
    palette: body.palette || {},
    silhouette: body.silhouette || "",
    outfit: body.outfit || "",
    weapon: body.weapon || "",
    approvalStatus: "planned",
    version: 1,
    nextAction: "Criar conceito",
  });
  await ensureInitialStatesSupabase(id);
  await persistCatalogFromSupabase();
  return character;
}

async function updateCharacterSupabase(id, body) {
  const existing = assertSupabase(await supabase.from("characters").select("*").eq("id", id).maybeSingle());
  if (!existing) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const updated = await upsertCharacterSupabase({
    ...hydrateCharacter(existing),
    ...body,
    id,
  });
  await persistCatalogFromSupabase();
  return updated;
}

async function deleteCharacterSupabase(id) {
  const existing = assertSupabase(await supabase.from("characters").select("*").eq("id", id).maybeSingle());
  if (!existing) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(existing);

  const statesCount = await supabase.from("states").select("character_id", { count: "exact", head: true }).eq("character_id", id);
  assertSupabase(statesCount);
  const assetsCount = await supabase.from("assets").select("id", { count: "exact", head: true }).eq("character_id", id);
  assertSupabase(assetsCount);
  const jobsCount = await supabase.from("jobs").select("id", { count: "exact", head: true }).eq("character_id", id);
  assertSupabase(jobsCount);

  assertSupabase(await supabase.from("references_gallery").update({
    character_id: null,
    updated_at: now(),
  }).eq("character_id", id));
  assertSupabase(await supabase.from("characters").delete().eq("id", id));

  await persistCatalogFromSupabase();
  return {
    id,
    displayName: character.displayName,
    deletedStates: statesCount.count || 0,
    deletedAssets: assetsCount.count || 0,
    deletedJobs: jobsCount.count || 0,
    referencesPreserved: true,
  };
}

async function importCharactersFromCsvSupabase(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) {
    throw Object.assign(new Error("CSV precisa ter cabecalho e ao menos uma linha de personagem."), { statusCode: 400 });
  }

  const headerMap = new Map(rows[0].map((header, index) => [normalizeHeader(header), index]));
  const requiredHeaders = ["nome", "familia", "funcao", "tier", "estagio", "silhueta", "roupa", "arma"];
  const missingHeaders = requiredHeaders.filter((header) => !headerMap.has(header));
  if (missingHeaders.length) {
    throw Object.assign(new Error(`CSV sem colunas obrigatorias: ${missingHeaders.join(", ")}`), { statusCode: 400 });
  }

  const getValue = (row, header) => String(row[headerMap.get(header)] ?? "").trim();
  const imported = [];
  const skipped = [];

  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    const displayName = getValue(row, "nome");
    if (!displayName) {
      skipped.push({ row: index + 1, reason: "Nome vazio" });
      continue;
    }

    const id = generateIdFromName(displayName);
    if (!id) {
      skipped.push({ row: index + 1, reason: "Nome sem caracteres validos para ID" });
      continue;
    }

    const existing = assertSupabase(await supabase.from("characters").select("*").eq("id", id).maybeSingle());
    await upsertCharacterSupabase({
      id,
      displayName,
      family: getValue(row, "familia"),
      role: getValue(row, "funcao") || "melee",
      tier: getValue(row, "tier") || "common",
      firstStage: Number.parseInt(getValue(row, "estagio"), 10) || 1,
      facing: existing?.facing || "right",
      masterFrame: existing?.master_frame || "256x256",
      runtimeFrame: existing?.runtime_frame || "128x128",
      palette: storedOrCsvPalette(existing, getValue(row, "paleta")),
      silhouette: getValue(row, "silhueta"),
      outfit: getValue(row, "roupa"),
      weapon: getValue(row, "arma"),
      approvalStatus: existing?.approval_status || "planned",
      version: existing?.version || 1,
      nextAction: existing?.next_action || "Criar conceito",
    });
    await ensureInitialStatesSupabase(id);
    imported.push({ row: index + 1, id, displayName, action: existing ? "updated" : "created" });
  }

  await persistCatalogFromSupabase();
  return {
    imported: imported.length,
    created: imported.filter((item) => item.action === "created").length,
    updated: imported.filter((item) => item.action === "updated").length,
    skipped,
    rows: imported,
    importedAt: now(),
  };
}

async function createReferenceSupabase(body) {
  let path = body.path || null;
  let storage = null;
  if (path) {
    const full = safeResolve(path);
    if (!existsSync(full)) throw Object.assign(new Error("Reference path does not exist."), { statusCode: 400 });
    path = relPath(full);
    storage = await uploadLocalFile(path, storagePathForLocal(path, "references"));
  }
  const id = await addReferenceSupabase({
    characterId: body.characterId || null,
    title: body.title || (path ? path.split("/").at(-1) : "Reference"),
    path,
    storageBucket: storage?.storageBucket || null,
    storagePath: storage?.storagePath || null,
    publicUrl: storage?.publicUrl || null,
    kind: body.kind || "style reference",
    priority: body.priority || "auxiliary",
    classification: body.classification || [body.kind || "style reference"],
    notes: body.notes || "",
    active: body.active !== false,
  });
  await persistCatalogFromSupabase();
  return hydrateReference(assertSupabase(await supabase.from("references_gallery").select("*").eq("id", id).single()));
}

async function updateReferenceSupabase(id, body) {
  const existing = assertSupabase(await supabase.from("references_gallery").select("*").eq("id", id).maybeSingle());
  if (!existing) throw Object.assign(new Error("Reference not found."), { statusCode: 404 });
  const reference = hydrateReference(existing);
  const updated = {
    title: body.title ?? reference.title,
    kind: body.kind ?? reference.kind,
    priority: body.priority ?? reference.priority,
    classification_json: JSON.stringify(body.classification ?? reference.classification),
    notes: body.notes ?? reference.notes,
    active: typeof body.active === "boolean" ? body.active : reference.active,
    updated_at: now(),
  };
  const data = assertSupabase(await supabase.from("references_gallery").update(updated).eq("id", id).select().single());
  await persistCatalogFromSupabase();
  return hydrateReference(data);
}

async function sendCharacterToReferencesSupabase(characterId) {
  const characterRow = assertSupabase(await supabase.from("characters").select("*").eq("id", characterId).maybeSingle());
  if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(characterRow);
  const acceptedStatuses = ["approved", "technical_pass_pending_visual_approval"];
  const approvedStateRows = assertSupabase(await supabase
    .from("states")
    .select("state")
    .eq("character_id", characterId)
    .eq("status", "approved"));
  const approvedStates = new Set(approvedStateRows.map((row) => row.state));
  const assets = assertSupabase(
    await supabase.from("assets").select("*").eq("character_id", characterId).in("status", acceptedStatuses).order("state").order("id"),
  ).map(hydrateAsset).filter((asset) => approvedStates.has(asset.state)
    && (asset.storagePath || (asset.path && existsSync(safeResolve(asset.path)))));

  if (!assets.length) {
    throw Object.assign(
      new Error("Nenhum asset aprovado ou tecnicamente valido encontrado para enviar como referencia."),
      { statusCode: 400 },
    );
  }

  const references = [];
  for (const asset of assets) {
    let storagePath = asset.storagePath;
    let storageBucket = asset.storageBucket || SUPABASE_BUCKET;
    let publicUrl = asset.publicUrl || null;
    if (!storagePath && asset.path && existsSync(safeResolve(asset.path))) {
      const uploaded = await uploadLocalFile(asset.path, storagePathForLocal(asset.path, "references"));
      storagePath = uploaded.storagePath;
      storageBucket = uploaded.storageBucket;
      publicUrl = uploaded.publicUrl;
    }
    const classification = ["style reference", "palette reference", "proportion reference", "framing reference"];
    if ((asset.frameCount || 0) > 1) classification.push("animation reference");
    const existed = storagePath
      ? assertSupabase(await supabase.from("references_gallery").select("id").eq("storage_path", storagePath).maybeSingle())
      : null;
    const id = await addReferenceSupabase({
      characterId: null,
      title: `${character.displayName} - ${asset.state}`,
      path: asset.path || null,
      storageBucket,
      storagePath,
      publicUrl,
      kind: "style reference",
      priority: "auxiliary",
      classification,
      notes: `Referencia global criada a partir do personagem ${character.displayName} (${character.id}), estado ${asset.state}, asset #${asset.id}, status ${asset.status}. Usar para estilo/paleta/proporcao; nao usar como identidade de outros personagens.`,
      active: true,
    });
    references.push({ id, path: asset.path, storagePath, state: asset.state, action: existed ? "updated" : "created" });
  }

  await persistCatalogFromSupabase();
  return {
    characterId: character.id,
    displayName: character.displayName,
    exported: references.length,
    created: references.filter((item) => item.action === "created").length,
    updated: references.filter((item) => item.action === "updated").length,
    references,
  };
}

function composePrompt({ character, state, instruction, sourceAssetPath, referencePaths = [], references = [] }) {
  const spec = stateSpec(state);
  const entityRoot = entityRootForCharacter(character);
  const identityPath = join(ROOT, "art-pipeline", "sources", entityRoot, character.family || "uncategorized", character.id, "identity-lock.md");
  const identityText = existsSync(identityPath) ? readFileSync(identityPath, "utf8") : "";
  const basePromptPath = join(ROOT, "art-pipeline", "sources", entityRoot, character.family || "uncategorized", character.id, `${state}-v1.prompt.txt`);
  const basePrompt = existsSync(basePromptPath) ? readFileSync(basePromptPath, "utf8") : "";
  const referenceList = references.length
    ? references
    : referencePaths.map((path) => ({ path, classification: ["style reference"] }));
  const activeReferences = referenceList.length
    ? [
      "Reference handling:",
      "Use each reference according to the usage label below. A reference marked STYLE ONLY contributes only pixel-art language, palette relationships, outline treatment, cluster shading, framing and animation readability.",
      ...referenceList.map((reference) => {
        const label = reference.title || reference.path || reference.storagePath || "reference image";
        const usage = referenceUsage(reference, character);
        return usage === "IDENTITY + STYLE"
          ? `- ${label}: IDENTITY + STYLE for this same character.`
          : `- ${label}: STYLE ONLY. Do not copy its species, face, anatomy, clothing, weapon, colors as identity, pose identity or silhouette.`;
      }),
    ].join("\n")
    : "";
  const layout = spec.frames === 1
    ? "Required output layout: one full-body character sprite, no animation sheet."
    : `Required output layout: ${spec.frames} full-body animation frames in a ${spec.grid} grid, row-major order from left to right and top to bottom.`;

  return [
    "Dream Path RPG sprite generation request.",
    `Character: ${character.displayName} (${character.id}).`,
    `Catalog family: ${character.family || "unspecified"}; role: ${character.role || "unspecified"}; tier: ${character.tier || "unspecified"}.`,
    `Entity type lock: ${entityTypeForCharacter(character)}.`,
    isHeroCharacter(character)
      ? "This output must be an original HERO defined by the catalog: human or humanoid hero design, not a goblin, monster or altered copy of a monster reference."
      : "This output must remain the requested creature and must not inherit the identity of another character.",
    `State: ${state}.`,
    `Animation goal: ${spec.description}.`,
    layout,
    `Catalog silhouette: ${character.silhouette || "use the catalog silhouette"}.`,
    `Catalog outfit: ${character.outfit || "use the catalog outfit"}.`,
    `Catalog weapon: ${character.weapon || "use the catalog weapon"}.`,
    progressionInstruction(character),
    `Catalog palette: ${paletteDescription(character.palette)}.`,
    `Target/source asset: ${sourceAssetPath || "none"}.`,
    "Keep the target catalog identity locked: its own anatomy, outfit, weapon, palette family, outline weight and facing direction.",
    requestsPaletteChange(instruction)
      ? "A palette or color change was explicitly requested; apply only that requested color change and keep all other colors stable."
      : "Color lock: preserve the source asset hue, brightness, saturation, outline darkness and material palette; do not apply a bright filter or warm/cool color wash.",
    "Grid safety: every frame must be fully contained in its own cell with at least 24px transparent margin from every cell boundary.",
    gridSafetyInstruction(character),
    "Output a clean PNG sprite with real transparent alpha. No baked checkerboard, no background, no text, no UI, no watermark.",
    "Use fantasy pixel art with clear clusters, selective dark outline and nearest-neighbor readability.",
    "Frame target: each final frame must read as 256x256 master-frame composition, feet near Y=236, at least 16px transparent margin.",
    `Scale target: the dense body mass should stay close to ${SPRITE_TARGET_APPARENT_HEIGHT}px apparent height.`,
    scaleCompositionInstruction(character, state),
    "For animation sheets, keep the same character anchor and do not trade away the book or effects to fit the cell.",
    "Do not draw grid lines, labels, numbers, separators or frame captions.",
    activeReferences,
    identityText ? `\nIdentity lock:\n${identityText}` : "",
    basePrompt ? `\nBase prompt:\n${basePrompt}` : "",
    compositionCorrectionInstruction(character, state, instruction, sourceAssetPath),
    `\nUser correction:\n${instruction}`,
  ].filter(Boolean).join("\n");
}

function validationFailureMessage(validation) {
  const failures = validation?.failures || [];
  const scale = validation?.scale || {};
  const scaleFailure = failures.find((failure) => failure.includes("apparent body scale outside target"));
  if (scaleFailure && (scale.medianApparentHeight || scale.maxApparentHeight) && scale.targetApparentHeight) {
    const limitingBy = (scale.limitingBy || []).map((axis) => axis === "width" ? "largura" : "altura");
    const limitingText = limitingBy.length ? ` pela ${limitingBy.join(" e pela ")}` : "";
    const measuredHeight = scale.medianApparentHeight || scale.maxApparentHeight;
    const measuredLabel = scale.medianApparentHeight ? "mediana" : "maxima";
    const rangeText = scale.minApparentHeight && scale.maxApparentHeight
      ? ` (faixa ${scale.minApparentHeight}-${scale.maxApparentHeight}px)`
      : "";
    return [
      `Escala aparente do corpo fora do alvo: ${measuredLabel} ${measuredHeight}px${rangeText}; alvo ${scale.targetApparentHeight}px +/- ${scale.targetApparentHeightTolerance || 0}px.`,
      `A composicao ficou limitada${limitingText} da silhueta completa.`,
      "Gere novamente com a arma longa ou pesada inclinada, com arco de ataque compacto ou recolhida junto ao corpo; nao deixe pes ou arma serem cortados.",
    ].join(" ");
  }
  return failures.join("; ") || "Falha na validacao tecnica.";
}

function prepareWarningFromNotes(notes) {
  return String(notes || "").match(/Prepare warning:\s*(.+?)(?:\s+Aceito manualmente|$)/)?.[1] || null;
}

function assetTechnicalIssue(asset, validation) {
  const prepareWarning = prepareWarningFromNotes(asset?.notes);
  return [
    prepareWarning,
    validation?.pass ? null : validationFailureMessage(validation),
  ].filter(Boolean).join(" ") || "Falha na validacao tecnica.";
}

function insertMessage(characterId, state, role, content, jobId = null) {
  db.prepare(`
    INSERT INTO messages (character_id, state, role, content, job_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(characterId, state, role, content, jobId, now());
}

function insertJob({ characterId, state, instruction, prompt, sourceAssetPath }) {
  return Number(db.prepare(`
    INSERT INTO jobs (
      character_id, state, kind, status, instruction, prompt, source_asset_path, created_at, updated_at
    )
    VALUES (?, ?, 'regeneration', 'queued', ?, ?, ?, ?, ?)
  `).run(characterId, state, instruction, prompt, sourceAssetPath || null, now(), now()).lastInsertRowid);
}

function updateJob(id, changes) {
  const existing = hydrateJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(id));
  const updated = { ...existing, ...changes };
  db.prepare(`
    UPDATE jobs
    SET status=?, output_path=?, raw_output_path=?, validation_report=?, error=?, updated_at=?
    WHERE id=?
  `).run(
    updated.status,
    updated.outputPath || null,
    updated.rawOutputPath || null,
    updated.validationReport || null,
    updated.error || null,
    now(),
    id,
  );
}

async function callOpenAIImage({
  prompt,
  imagePaths = [],
  size = "1024x1024",
  quality = process.env.OPENAI_IMAGE_QUALITY || "medium",
  background = "transparent",
  outputFormat = "png",
}) {
  const model = process.env.OPENAI_IMAGE_MODEL || "gpt-image-2";
  if (imagePaths.length) {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    form.append("size", size);
    form.append("quality", quality);
    form.append("output_format", outputFormat);
    form.append("background", background);
    for (const imagePath of imagePaths.slice(0, 8)) {
      const full = safeResolve(imagePath);
      const content = readFileSync(full);
      form.append("image[]", new Blob([content], { type: mimeType(full).split(";")[0] }), basename(full));
    }

    const response = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}` },
      body: form,
    });
    return imageBufferFromResponse(response);
  }

  const response = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt,
      size,
      quality,
      output_format: outputFormat,
      background,
      n: 1,
    }),
  });
  return imageBufferFromResponse(response);
}

async function imageBufferFromResponse(response) {
  const payloadText = await response.text();
  if (!response.ok) {
    throw new Error(payloadText || `OpenAI image request failed with ${response.status}`);
  }
  const payload = JSON.parse(payloadText);
  const b64 = payload.data?.[0]?.b64_json;
  if (!b64) throw new Error("OpenAI response did not include b64_json image data.");
  return Buffer.from(b64, "base64");
}

function runPython(args) {
  const result = spawnSync("python", args, {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function lockSpritePalette(inputPath, referencePath) {
  const result = runPython([
    "art-pipeline/tools/lock_sprite_palette.py",
    "--input",
    inputPath,
    "--reference",
    referencePath,
    "--output",
    inputPath,
  ]);
  if (result.code !== 0) {
    throw new Error(`Palette lock failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function prepareWarningFromResult(result, character = null) {
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const warning = output.match(/^PREPARE_WARNING:\s*(.+)$/m);
  if (!warning) return null;
  const message = warning[1].trim();
  return isBowCharacter(character)
    ? message.replace(
      "every book, hand, effect and limb",
      "the bow, bow string, arrow, hands, effects and limbs",
    )
    : message;
}

async function assetPreviewSource(assetId) {
  let asset;
  let state;
  if (shouldUseSupabase()) {
    const assetRow = assertSupabase(await supabase.from("assets").select("*").eq("id", assetId).maybeSingle());
    if (!assetRow) throw Object.assign(new Error("Asset nao encontrado."), { statusCode: 404 });
    asset = hydrateAsset(assetRow);
    const stateRow = assertSupabase(await supabase
      .from("states")
      .select("*")
      .eq("character_id", asset.characterId)
      .eq("state", asset.state)
      .maybeSingle());
    state = stateRow ? hydrateState(stateRow) : null;
  } else {
    const assetRow = db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId);
    if (!assetRow) throw Object.assign(new Error("Asset nao encontrado."), { statusCode: 404 });
    asset = hydrateAsset(assetRow);
    const stateRow = db.prepare("SELECT * FROM states WHERE character_id = ? AND state = ?")
      .get(asset.characterId, asset.state);
    state = stateRow ? hydrateState(stateRow) : null;
  }

  const previewPath = asset.animatedPreview || state?.animatedPreview || null;
  const sourcePath = asset.path || state?.path || null;
  const sourceStoragePath = asset.storagePath || state?.storagePath || null;
  const candidates = [
    { localPath: sourcePath, storagePath: sourceStoragePath, isPreview: false },
    { localPath: previewPath, storagePath: previewPath, isPreview: true },
  ].filter((candidate) => candidate.localPath || candidate.storagePath);
  let localPath = null;
  let selectedCandidate = null;
  if (shouldUseSupabase()) {
    for (const candidate of candidates) {
      try {
        localPath = await resolveSupabaseExportResource(asset.characterId, {
          localPath: candidate.localPath,
          storageBucket: asset.storageBucket || state?.storageBucket || SUPABASE_BUCKET,
          storagePath: candidate.storagePath,
        });
        if (localPath) {
          selectedCandidate = candidate;
          break;
        }
      } catch {
        // Try the preview path when the source file is unavailable.
      }
    }
  } else {
    for (const candidate of candidates) {
      localPath = existingLocalPath(candidate.localPath);
      if (localPath) {
        selectedCandidate = candidate;
        break;
      }
    }
  }
  if (!localPath) {
    throw Object.assign(new Error("Este asset nao possui arquivo de preview ou spritesheet disponivel."), { statusCode: 404 });
  }

  return {
    asset,
    state,
    localPath,
    isPreview: Boolean(selectedCandidate?.isPreview),
  };
}

async function createSlowAssetPreview(assetId, fps) {
  const source = await assetPreviewSource(assetId);
  const outputPath = `.cache/slow-previews/asset-${assetId}-fps-${fps}.gif`;
  const result = runPython([
    "art-pipeline/tools/slow_sprite_preview.py",
    "--input",
    source.localPath,
    "--output",
    outputPath,
    "--fps",
    String(fps),
    "--frame-size",
    "256x256",
    "--expected-frames",
    String(Number(source.asset.frameCount || source.state?.frames || 0)),
    "--scale",
    source.isPreview ? "1" : "4",
  ]);
  if (result.code !== 0 || !existsSync(safeResolve(outputPath))) {
    throw Object.assign(
      new Error(`Falha ao criar preview lento: ${result.stderr || result.stdout}`),
      { statusCode: 500 },
    );
  }
  return outputPath;
}

function stateOutputPath(character, state, suffix) {
  const family = character.family || "uncategorized";
  return `art-pipeline/sources/${entityRootForCharacter(character)}/${family}/${character.id}/${state}-${suffix}.png`;
}

async function createGeneration(body) {
  const characterRow = db.prepare("SELECT * FROM characters WHERE id = ?").get(body.characterId);
  if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(characterRow);
  const state = body.state || "idle";
  const spec = stateSpec(state);
  const instruction = String(body.instruction || "").trim() || defaultInstructionForState(character, state);
  const requiredSource = requiredSourceForState(character.id, state);

  let sourceAssetPath = body.sourceAssetPath || null;
  if (!sourceAssetPath && body.sourceAssetId) {
    const sourceAsset = db.prepare("SELECT * FROM assets WHERE id = ?").get(Number(body.sourceAssetId));
    sourceAssetPath = sourceAsset?.path || null;
  }
  if (!sourceAssetPath && requiredSource) {
    sourceAssetPath = requiredSource.path;
  }
  let references = [];
  let referencePaths = Array.isArray(body.referencePaths) ? body.referencePaths.filter(Boolean) : [];
  if (!referencePaths.length && Array.isArray(body.referenceIds) && body.referenceIds.length) {
    const placeholders = body.referenceIds.map(() => "?").join(",");
    references = db.prepare(`SELECT * FROM references_gallery WHERE id IN (${placeholders}) AND active = 1`)
      .all(...body.referenceIds.map(Number))
      .map(hydrateReference);
    referencePaths = references
      .map((reference) => reference.path || reference.storagePath || reference.title)
      .filter(Boolean);
  }
  if (requiredSource?.path && requiredSource.path !== sourceAssetPath && !referencePaths.includes(requiredSource.path)) {
    referencePaths.unshift(requiredSource.path);
  }
  const omitSourceForComposition = shouldRecomposeWithoutSource(state, instruction, sourceAssetPath);
  const lockPalette = shouldLockPalette(instruction, sourceAssetPath)
    && existsSync(safeResolve(sourceAssetPath));
  const imagePaths = [];
  if (!omitSourceForComposition && sourceAssetPath && existsSync(safeResolve(sourceAssetPath))) imagePaths.push(sourceAssetPath);
  for (const referencePath of referencePaths) {
    if (referencePath && existsSync(safeResolve(referencePath))) imagePaths.push(referencePath);
  }

  const prompt = composePrompt({
    character,
    state,
    instruction,
    sourceAssetPath: omitSourceForComposition ? null : sourceAssetPath,
    referencePaths,
  });
  const jobId = insertJob({ characterId: character.id, state, instruction, prompt, sourceAssetPath });
  insertMessage(character.id, state, "user", instruction, jobId);

  if (!process.env.OPENAI_API_KEY) {
    updateJob(jobId, {
      status: "awaiting_api_key",
      error: "OPENAI_API_KEY is not configured.",
    });
    insertMessage(
      character.id,
      state,
      "assistant",
      "Job registrado. Configure OPENAI_API_KEY e reenvie para gerar a imagem.",
      jobId,
    );
    return hydrateJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId));
  }

  updateJob(jobId, { status: "running" });
  try {
    const imageBuffer = await callOpenAIImage({ prompt, imagePaths });
    const rawPath = `art-pipeline/previews/${character.id}-${state}-job-${jobId}-raw.png`;
    const outputPath = stateOutputPath(character, state, `job-${jobId}`);
    mkdirSync(resolve(safeResolve(rawPath), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(outputPath), ".."), { recursive: true });
    writeFileSync(safeResolve(rawPath), imageBuffer);

    const prepare = runPython([
      "art-pipeline/tools/prepare_sprite_sheet.py",
      "--input",
      rawPath,
      "--output",
      outputPath,
      "--canvas-size",
      "256x256",
      "--frames",
      String(spec.frames),
      "--grid",
      spec.grid,
      "--min-margin",
      "16",
      "--expected-feet-y",
      "236",
      ...spriteCleanupPrepareArgs(character),
      ...spriteScalePrepareArgs(),
    ]);
    if (prepare.code !== 0) {
      throw new Error(`Prepare failed: ${prepare.stderr || prepare.stdout}`);
    }
    const prepareWarning = prepareWarningFromResult(prepare, character);
    if (lockPalette) lockSpritePalette(outputPath, sourceAssetPath);

    const validation = runValidation({
      input: outputPath,
      characterId: character.id,
      state,
      frameSize: "256x256",
      expectedFeetY: 236,
      fps: spec.fps,
      expectedFrames: spec.frames,
    });
    const technicalPass = validation.pass && !prepareWarning;
    const technicalIssue = [
      prepareWarning,
      validation.pass ? null : validationFailureMessage(validation),
    ].filter(Boolean).join(" ");

    const assetPayload = {
      characterId: character.id,
      state,
      path: outputPath,
      kind: "generated",
      status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
      frameCount: validation.frameCount || spec.frames,
      fps: spec.fps,
      validationReport: validation.outputs?.report || null,
      contactSheet: validation.outputs?.contactSheet || null,
      animatedPreview: validation.outputs?.animatedPreviewUpscaled || validation.outputs?.animatedPreview || null,
      notes: `Generated by job ${jobId}.${prepareWarning ? ` Prepare warning: ${prepareWarning}` : ""}${lockPalette ? " Palette luminance locked to source asset." : ""}`,
    };
    const assetId = upsertAsset(assetPayload);
    syncStateFromAsset(assetPayload, assetPayload.status, validation);
    persistCatalogFromDb();

    updateJob(jobId, {
      status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
      outputPath,
      rawOutputPath: rawPath,
      validationReport: validation.outputs?.report || null,
      error: technicalPass ? null : technicalIssue,
    });
    insertMessage(
      character.id,
      state,
      "assistant",
      technicalPass
        ? `Imagem gerada e validada como asset #${assetId}: ${outputPath}`
        : `Imagem gerada, mas requer revisao tecnica: ${technicalIssue}`,
      jobId,
    );
    return hydrateJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId));
  } catch (error) {
    updateJob(jobId, { status: "failed", error: error.message });
    insertMessage(character.id, state, "assistant", `Falha na geracao: ${error.message}`, jobId);
    return hydrateJob(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId));
  }
}

function runValidation({
  input,
  characterId,
  state,
  frameSize = "256x256",
  expectedFeetY = 236,
  fps = 8,
  expectedFrames = null,
  outputDir = "art-pipeline/previews",
}) {
  const result = runPython([
    "art-pipeline/tools/validate_sprite_asset.py",
    "--input",
    input,
    "--entity",
    characterId,
    "--state",
    state,
    "--frame-size",
    frameSize,
    "--expected-feet-y",
    String(expectedFeetY),
    "--fps",
    String(fps),
    "--expected-frames",
    String(expectedFrames || stateSpec(state).frames),
    ...spriteScaleValidationArgs(),
    "--output-dir",
    outputDir,
  ]);
  const reportMatch = result.stdout.match(/\{[\s\S]*\}\s*$/);
  if (!reportMatch) {
    throw new Error(`Validation did not return JSON. ${result.stderr || result.stdout}`);
  }
  return JSON.parse(reportMatch[0]);
}

async function uploadValidationOutputs(validation, prefix) {
  const outputs = validation.outputs || {};
  const uploaded = {};
  for (const [key, value] of Object.entries(outputs)) {
    if (!value || !existsSync(safeResolve(value))) continue;
    const storage = await uploadLocalFile(value, storagePathForLocal(value, prefix));
    uploaded[key] = storage.storagePath;
  }
  return uploaded;
}

async function insertMessageSupabase(characterId, state, role, content, jobId = null) {
  assertSupabase(await supabase.from("messages").insert({
    character_id: characterId,
    state,
    role,
    content,
    job_id: jobId,
  }));
}

async function insertJobSupabase({ characterId, state, instruction, prompt, sourceAssetPath }) {
  const data = assertSupabase(await supabase.from("jobs").insert({
    character_id: characterId,
    state,
    kind: "regeneration",
    status: "queued",
    instruction,
    prompt,
    source_asset_path: sourceAssetPath || null,
    updated_at: now(),
  }).select().single());
  return hydrateJob(data).id;
}

async function updateJobSupabase(id, changes) {
  const existing = hydrateJob(assertSupabase(await supabase.from("jobs").select("*").eq("id", id).single()));
  const updated = { ...existing, ...changes };
  assertSupabase(await supabase.from("jobs").update({
    status: updated.status,
    output_path: updated.outputPath || null,
    raw_output_path: updated.rawOutputPath || null,
    validation_report: updated.validationReport || null,
    error: updated.error || null,
    updated_at: now(),
  }).eq("id", id));
}

async function remoteReferencesByIds(referenceIds) {
  if (!Array.isArray(referenceIds) || !referenceIds.length) return [];
  return assertSupabase(
    await supabase.from("references_gallery").select("*").in("id", referenceIds.map(Number)).eq("active", true),
  ).map(hydrateReference);
}

async function latestApprovedAssetSupabase(characterId, stateName) {
  const state = assertSupabase(await supabase
    .from("states")
    .select("status")
    .eq("character_id", characterId)
    .eq("state", stateName)
    .maybeSingle());
  if (state && state.status !== "approved") return null;
  const row = assertSupabase(await supabase
    .from("assets")
    .select("*")
    .eq("character_id", characterId)
    .eq("state", stateName)
    .eq("status", "approved")
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle());
  return row ? hydrateAsset(row) : null;
}

async function requiredSourceForStateSupabase(characterId, stateName) {
  const sourceState = stateSpec(stateName).sourceState;
  if (!sourceState) return null;
  const sourceAsset = await latestApprovedAssetSupabase(characterId, sourceState);
  if (!sourceAsset) {
    throw Object.assign(
      new Error(`Antes de gerar ${stateName}, aprove o estado ${sourceState}.`),
      { statusCode: 400 },
    );
  }
  return sourceAsset;
}

async function resetDownstreamAfterConceptApprovalSupabase(characterId) {
  const downstreamStates = ["idle", "run", "attack", "hit", "death"];
  assertSupabase(await supabase.from("assets").update({
    status: "superseded",
    updated_at: now(),
  }).eq("character_id", characterId).in("state", downstreamStates).neq("status", "superseded"));
  assertSupabase(await supabase.from("jobs").update({
    status: "superseded",
    error: "Superseded after concept approval.",
    updated_at: now(),
  }).eq("character_id", characterId).in("state", downstreamStates)
    .not("status", "eq", "superseded")
    .not("status", "eq", "failed"));
  for (const stateName of downstreamStates) {
    assertSupabase(await supabase.from("states").update({
      status: stateName === "idle" ? "planned" : "blocked_until_idle",
      updated_at: now(),
    }).eq("character_id", characterId).eq("state", stateName));
  }
}

async function syncCharacterWorkflowSupabase(characterId) {
  const states = assertSupabase(await supabase.from("states").select("*").eq("character_id", characterId)).map(hydrateState);
  assertSupabase(await supabase.from("characters").update({
    approval_status: approvalStatusFromStates(states),
    next_action: nextActionFromStates(states),
    updated_at: now(),
  }).eq("id", characterId));
}

async function syncStateFromAssetSupabase(asset, status, validation) {
  const preview = assetPreviewFields(asset, validation);
  await upsertStateSupabase(asset.characterId, asset.state, {
    status,
    path: asset.path || null,
    storageBucket: asset.storageBucket || SUPABASE_BUCKET,
    storagePath: asset.storagePath || null,
    publicUrl: asset.publicUrl || null,
    version: 1,
    frames: preview.frameCount,
    fps: preview.fps,
    validationReport: preview.validationReport,
    contactSheet: preview.contactSheet,
    animatedPreview: preview.animatedPreview,
    notes: asset.notes || "",
  });
  await syncCharacterWorkflowSupabase(asset.characterId);
}

async function createGenerationSupabase(body) {
  const characterRow = assertSupabase(await supabase.from("characters").select("*").eq("id", body.characterId).maybeSingle());
  if (!characterRow) throw Object.assign(new Error("Character not found."), { statusCode: 404 });
  const character = hydrateCharacter(characterRow);
  const state = body.state || "idle";
  const spec = stateSpec(state);
  const instruction = String(body.instruction || "").trim() || defaultInstructionForState(character, state);
  const requiredSource = await requiredSourceForStateSupabase(character.id, state);

  let sourceAsset = null;
  if (body.sourceAssetId) {
    sourceAsset = assertSupabase(await supabase.from("assets").select("*").eq("id", Number(body.sourceAssetId)).maybeSingle());
  }
  let sourceAssetPath = body.sourceAssetPath || sourceAsset?.path || sourceAsset?.storage_path || null;
  if (!sourceAssetPath && requiredSource) {
    sourceAssetPath = requiredSource.path || requiredSource.storagePath;
  }
  let references = await remoteReferencesByIds(body.referenceIds || []);
  let referencePaths = references.map((reference) => reference.path || reference.storagePath || reference.title).filter(Boolean);
  if (!referencePaths.length && Array.isArray(body.referencePaths)) {
    referencePaths = body.referencePaths.filter(Boolean);
    references = referencePaths.map((path) => ({ path, classification: ["style reference"] }));
  }
  const requiredSourcePath = requiredSource?.path || requiredSource?.storagePath || null;
  if (requiredSourcePath && requiredSourcePath !== sourceAssetPath && !referencePaths.includes(requiredSourcePath)) {
    referencePaths.unshift(requiredSourcePath);
  }
  const omitSourceForComposition = shouldRecomposeWithoutSource(state, instruction, sourceAssetPath);
  const paletteReferencePath = sourceAsset
    ? await localPathForRemoteAsset(hydrateAsset(sourceAsset))
    : sourceAssetPath && existsSync(safeResolve(sourceAssetPath))
      ? sourceAssetPath
      : requiredSource
        ? await localPathForRemoteAsset(requiredSource)
        : null;
  const lockPalette = shouldLockPalette(instruction, paletteReferencePath);

  const prompt = composePrompt({
    character,
    state,
    instruction,
    sourceAssetPath: omitSourceForComposition ? null : sourceAssetPath,
    referencePaths,
    references,
  });
  const jobId = await insertJobSupabase({ characterId: character.id, state, instruction, prompt, sourceAssetPath });
  await insertMessageSupabase(character.id, state, "user", instruction, jobId);

  if (!process.env.OPENAI_API_KEY) {
    await updateJobSupabase(jobId, {
      status: "awaiting_api_key",
      error: "OPENAI_API_KEY is not configured.",
    });
    await insertMessageSupabase(
      character.id,
      state,
      "assistant",
      "Job registrado. Configure OPENAI_API_KEY e reenvie para gerar a imagem.",
      jobId,
    );
    return hydrateJob(assertSupabase(await supabase.from("jobs").select("*").eq("id", jobId).single()));
  }

  const imagePaths = [];
  if (sourceAsset && !omitSourceForComposition) {
    if (paletteReferencePath) imagePaths.push(paletteReferencePath);
  } else if (!omitSourceForComposition && body.sourceAssetPath && existsSync(safeResolve(body.sourceAssetPath))) {
    imagePaths.push(body.sourceAssetPath);
  } else if (!omitSourceForComposition && requiredSource) {
    if (paletteReferencePath) imagePaths.push(paletteReferencePath);
  }
  for (const reference of references) {
    if (reference.path && existsSync(safeResolve(reference.path))) {
      imagePaths.push(reference.path);
    } else if (reference.storagePath) {
      imagePaths.push(await downloadStorageFile(
        reference.storageBucket || SUPABASE_BUCKET,
        reference.storagePath,
        `.cache/supabase/${reference.storagePath}`,
      ));
    }
  }
  for (const referencePath of referencePaths) {
    if (referencePath && existsSync(safeResolve(referencePath)) && !imagePaths.includes(referencePath)) {
      imagePaths.push(referencePath);
    }
  }

  await updateJobSupabase(jobId, { status: "running" });
  try {
    const imageBuffer = await callOpenAIImage({ prompt, imagePaths });
    const rawLocalPath = `.cache/supabase/generated/${character.id}/${state}/job-${jobId}-raw.png`;
    const outputLocalPath = `.cache/supabase/generated/${character.id}/${state}/job-${jobId}.png`;
    mkdirSync(resolve(safeResolve(rawLocalPath), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(outputLocalPath), ".."), { recursive: true });
    writeFileSync(safeResolve(rawLocalPath), imageBuffer);

    const prepare = runPython([
      "art-pipeline/tools/prepare_sprite_sheet.py",
      "--input",
      rawLocalPath,
      "--output",
      outputLocalPath,
      "--canvas-size",
      "256x256",
      "--frames",
      String(spec.frames),
      "--grid",
      spec.grid,
      "--min-margin",
      "16",
      "--expected-feet-y",
      "236",
      ...spriteCleanupPrepareArgs(character),
      ...spriteScalePrepareArgs(),
    ]);
    if (prepare.code !== 0) throw new Error(`Prepare failed: ${prepare.stderr || prepare.stdout}`);
    const prepareWarning = prepareWarningFromResult(prepare, character);
    if (lockPalette) lockSpritePalette(outputLocalPath, paletteReferencePath);

    const validation = runValidation({
      input: outputLocalPath,
      characterId: character.id,
      state,
      frameSize: "256x256",
      expectedFeetY: 236,
      fps: spec.fps,
      expectedFrames: spec.frames,
      outputDir: `.cache/supabase/previews/${jobId}`,
    });
    const technicalPass = validation.pass && !prepareWarning;
    const technicalIssue = [
      prepareWarning,
      validation.pass ? null : validationFailureMessage(validation),
    ].filter(Boolean).join(" ");

    const mainStorage = await uploadLocalFile(outputLocalPath, `assets/${character.id}/${state}/job-${jobId}.png`);
    const rawStorage = await uploadLocalFile(rawLocalPath, `raw/${character.id}/${state}/job-${jobId}-raw.png`);
    const uploadedOutputs = await uploadValidationOutputs(validation, `previews/${character.id}/${state}/job-${jobId}`);

    const assetPayload = {
      characterId: character.id,
      state,
      path: outputLocalPath,
      storageBucket: mainStorage.storageBucket,
      storagePath: mainStorage.storagePath,
      publicUrl: mainStorage.publicUrl,
      kind: "generated",
      status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
      frameCount: validation.frameCount || spec.frames,
      fps: spec.fps,
      validationReport: uploadedOutputs.report || null,
      contactSheet: uploadedOutputs.contactSheet || null,
      animatedPreview: uploadedOutputs.animatedPreviewUpscaled || uploadedOutputs.animatedPreview || null,
      notes: `Generated by Supabase job ${jobId}.${prepareWarning ? ` Prepare warning: ${prepareWarning}` : ""}${lockPalette ? " Palette luminance locked to source asset." : ""}`,
    };
    const assetId = await upsertAssetSupabase(assetPayload);
    await syncStateFromAssetSupabase(assetPayload, assetPayload.status, validation);

    await updateJobSupabase(jobId, {
      status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
      outputPath: mainStorage.storagePath,
      rawOutputPath: rawStorage.storagePath,
      validationReport: uploadedOutputs.report || null,
      error: technicalPass ? null : technicalIssue,
    });
    await insertMessageSupabase(
      character.id,
      state,
      "assistant",
      technicalPass
        ? `Imagem gerada, enviada ao Supabase Storage e validada como asset #${assetId}.`
        : `Imagem enviada ao Supabase Storage, mas requer revisao tecnica: ${technicalIssue}`,
      jobId,
    );
    await persistCatalogFromSupabase();
    return hydrateJob(assertSupabase(await supabase.from("jobs").select("*").eq("id", jobId).single()));
  } catch (error) {
    await updateJobSupabase(jobId, { status: "failed", error: error.message });
    await insertMessageSupabase(character.id, state, "assistant", `Falha na geracao: ${error.message}`, jobId);
    return hydrateJob(assertSupabase(await supabase.from("jobs").select("*").eq("id", jobId).single()));
  }
}

async function validateAssetSupabase(assetId) {
  const row = assertSupabase(await supabase.from("assets").select("*").eq("id", assetId).maybeSingle());
  if (!row) throw Object.assign(new Error("Asset not found."), { statusCode: 404 });
  const asset = hydrateAsset(row);
  const spec = stateSpec(asset.state);
  const localPath = await localPathForRemoteAsset(asset);
  if (!localPath) throw Object.assign(new Error("Asset file is not available locally or in Supabase Storage."), { statusCode: 400 });
  const validation = runValidation({
    input: localPath,
    characterId: asset.characterId,
    state: asset.state,
    frameSize: "256x256",
    expectedFeetY: 236,
    fps: asset.fps || spec.fps,
    expectedFrames: spec.frames,
    outputDir: `.cache/supabase/validation/${assetId}`,
  });
  const uploadedOutputs = await uploadValidationOutputs(validation, `previews/${asset.characterId}/${asset.state}/asset-${assetId}`);
  const prepareWarning = prepareWarningFromNotes(asset.notes);
  const technicalPass = validation.pass && !prepareWarning;
  const assetPayload = {
    ...asset,
    status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
    frameCount: validation.frameCount || asset.frameCount || spec.frames,
    fps: asset.fps || spec.fps,
    validationReport: uploadedOutputs.report || asset.validationReport,
    contactSheet: uploadedOutputs.contactSheet || asset.contactSheet,
    animatedPreview: uploadedOutputs.animatedPreviewUpscaled || uploadedOutputs.animatedPreview || asset.animatedPreview,
  };
  assertSupabase(await supabase.from("assets").update({
    status: assetPayload.status,
    frame_count: assetPayload.frameCount,
    fps: assetPayload.fps,
    validation_report: assetPayload.validationReport,
    contact_sheet: assetPayload.contactSheet,
    animated_preview: assetPayload.animatedPreview,
    updated_at: now(),
  }).eq("id", assetId));
  await syncStateFromAssetSupabase(assetPayload, assetPayload.status, validation);
  await persistCatalogFromSupabase();
  return validation;
}

async function approveAssetSupabase(assetId, allowValidationFailure = false) {
  const row = assertSupabase(await supabase.from("assets").select("*").eq("id", assetId).maybeSingle());
  if (!row) throw Object.assign(new Error("Asset not found."), { statusCode: 404 });
  const asset = hydrateAsset(row);
  const spec = stateSpec(asset.state);
  const localPath = await localPathForRemoteAsset(asset);
  if (!localPath) throw Object.assign(new Error("Asset file is not available locally or in Supabase Storage."), { statusCode: 400 });

  const validation = runValidation({
    input: localPath,
    characterId: asset.characterId,
    state: asset.state,
    frameSize: "256x256",
    expectedFeetY: 236,
    fps: asset.fps || spec.fps,
    expectedFrames: spec.frames,
    outputDir: `.cache/supabase/approval/${assetId}`,
  });
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`Asset falhou na validacao: ${validationFailureMessage(validation)}`), { statusCode: 400 });
  }
  const uploadedOutputs = await uploadValidationOutputs(validation, `previews/${asset.characterId}/${asset.state}/asset-${assetId}`);
  const runtimeLocalPath = validation.outputs?.runtimeSheet && existsSync(safeResolve(validation.outputs.runtimeSheet))
    ? validation.outputs.runtimeSheet
    : localPath;
  const mainStorage = await uploadLocalFile(
    localPath,
    asset.storagePath || `assets/${asset.characterId}/${asset.state}/asset-${assetId}.png`,
  );
  const exportStorage = await uploadLocalFile(runtimeLocalPath, `exports/${asset.characterId}/${asset.state}-runtime.png`);
  const manualApprovalReason = assetTechnicalIssue(asset, validation);
  const assetPayload = {
    ...asset,
    status: "approved",
    storageBucket: mainStorage?.storageBucket || asset.storageBucket || SUPABASE_BUCKET,
    storagePath: mainStorage?.storagePath || asset.storagePath || null,
    publicUrl: mainStorage?.publicUrl || asset.publicUrl || null,
    frameCount: validation.frameCount || asset.frameCount || spec.frames,
    fps: asset.fps || spec.fps,
    validationReport: uploadedOutputs.report || asset.validationReport,
    contactSheet: uploadedOutputs.contactSheet || asset.contactSheet,
    animatedPreview: uploadedOutputs.animatedPreviewUpscaled || uploadedOutputs.animatedPreview || asset.animatedPreview,
    exportPath: exportStorage.storagePath,
    notes: allowValidationFailure
      ? `${asset.notes || ""} Aceito manualmente apesar do alerta tecnico: ${manualApprovalReason}`.trim()
      : asset.notes,
  };

  assertSupabase(await supabase.from("assets").update({
    status: "approved",
    storage_bucket: assetPayload.storageBucket,
    storage_path: assetPayload.storagePath,
    public_url: assetPayload.publicUrl,
    frame_count: assetPayload.frameCount,
    fps: assetPayload.fps,
    validation_report: assetPayload.validationReport,
    contact_sheet: assetPayload.contactSheet,
    animated_preview: assetPayload.animatedPreview,
    export_path: assetPayload.exportPath,
    notes: assetPayload.notes,
    updated_at: now(),
  }).eq("id", assetId));

  assertSupabase(await supabase.from("states").upsert({
    character_id: asset.characterId,
    state: asset.state,
    status: "approved",
    path: assetPayload.path || null,
    storage_bucket: assetPayload.storageBucket || SUPABASE_BUCKET,
    storage_path: assetPayload.storagePath,
    public_url: assetPayload.publicUrl || null,
    frames: assetPayload.frameCount,
    fps: assetPayload.fps,
    validation_report: assetPayload.validationReport,
    contact_sheet: assetPayload.contactSheet,
    animated_preview: assetPayload.animatedPreview,
    notes: assetPayload.notes,
    updated_at: now(),
  }, { onConflict: "character_id,state" }));

  if (asset.state === "concept") {
    await resetDownstreamAfterConceptApprovalSupabase(asset.characterId);
  }
  if (asset.state === "idle") {
    for (const nextState of ["run", "attack", "hit", "death"]) {
      assertSupabase(await supabase.from("states").update({
        status: "planned",
        updated_at: now(),
      }).eq("character_id", asset.characterId).eq("state", nextState).like("status", "blocked_%"));
    }
  }
  await syncCharacterWorkflowSupabase(asset.characterId);

  await persistCatalogFromSupabase();
  return hydrateAsset(assertSupabase(await supabase.from("assets").select("*").eq("id", assetId).single()));
}

function validateAsset(assetId) {
  const row = db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId);
  if (!row) throw Object.assign(new Error("Asset not found."), { statusCode: 404 });
  const asset = hydrateAsset(row);
  const spec = stateSpec(asset.state);
  const validation = runValidation({
    input: asset.path,
    characterId: asset.characterId,
    state: asset.state,
    frameSize: "256x256",
    expectedFeetY: 236,
    fps: asset.fps || spec.fps,
    expectedFrames: spec.frames,
  });
  const prepareWarning = prepareWarningFromNotes(asset.notes);
  const technicalPass = validation.pass && !prepareWarning;
  const assetPayload = {
    ...asset,
    status: technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed",
    frameCount: validation.frameCount || asset.frameCount || spec.frames,
    fps: asset.fps || spec.fps,
    validationReport: validation.outputs?.report || null,
    contactSheet: validation.outputs?.contactSheet || null,
    animatedPreview: validation.outputs?.animatedPreviewUpscaled || validation.outputs?.animatedPreview || null,
  };
  db.prepare(`
    UPDATE assets
    SET status=?, frame_count=?, fps=?, validation_report=?, contact_sheet=?, animated_preview=?, updated_at=?
    WHERE id=?
  `).run(
    assetPayload.status,
    assetPayload.frameCount,
    assetPayload.fps,
    assetPayload.validationReport,
    assetPayload.contactSheet,
    assetPayload.animatedPreview,
    now(),
    assetId,
  );
  syncStateFromAsset(assetPayload, assetPayload.status, validation);
  persistCatalogFromDb();
  return validation;
}

function approveAsset(assetId, allowValidationFailure = false) {
  const row = db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId);
  if (!row) throw Object.assign(new Error("Asset not found."), { statusCode: 404 });
  const asset = hydrateAsset(row);
  const spec = stateSpec(asset.state);
  const validation = runValidation({
    input: asset.path,
    characterId: asset.characterId,
    state: asset.state,
    frameSize: "256x256",
    expectedFeetY: 236,
    fps: asset.fps || spec.fps,
    expectedFrames: spec.frames,
  });
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`Asset falhou na validacao: ${validationFailureMessage(validation)}`), { statusCode: 400 });
  }
  const runtimeSource = validation?.outputs?.runtimeSheet || asset.path;
  const exportPath = `art-pipeline/exports/${asset.characterId}/${asset.state}-runtime.png`;
  mkdirSync(resolve(safeResolve(exportPath), ".."), { recursive: true });
  copyFileSync(safeResolve(runtimeSource), safeResolve(exportPath));
  const manualApprovalReason = assetTechnicalIssue(asset, validation);
  const assetPayload = {
    ...asset,
    status: "approved",
    frameCount: validation.frameCount || asset.frameCount || spec.frames,
    fps: asset.fps || spec.fps,
    validationReport: validation.outputs?.report || asset.validationReport || null,
    contactSheet: validation.outputs?.contactSheet || asset.contactSheet || null,
    animatedPreview: validation.outputs?.animatedPreviewUpscaled || validation.outputs?.animatedPreview || asset.animatedPreview || null,
    exportPath,
    notes: allowValidationFailure
      ? `${asset.notes || ""} Aceito manualmente apesar do alerta tecnico: ${manualApprovalReason}`.trim()
      : asset.notes,
  };

  db.prepare(`
    UPDATE assets
    SET status='approved', frame_count=?, fps=?, validation_report=?, contact_sheet=?, animated_preview=?, export_path=?, notes=?, updated_at=?
    WHERE id=?
  `).run(
    assetPayload.frameCount,
    assetPayload.fps,
    assetPayload.validationReport,
    assetPayload.contactSheet,
    assetPayload.animatedPreview,
    assetPayload.exportPath,
    assetPayload.notes,
    now(),
    assetId,
  );
  db.prepare(`
    UPDATE states
    SET status='approved', path=?, frames=?, fps=?, validation_report=?, contact_sheet=?, animated_preview=?, notes=?, updated_at=?
    WHERE character_id=? AND state=?
  `).run(
    assetPayload.path,
    assetPayload.frameCount,
    assetPayload.fps,
    assetPayload.validationReport,
    assetPayload.contactSheet,
    assetPayload.animatedPreview,
    assetPayload.notes,
    now(),
    asset.characterId,
    asset.state,
  );

  if (asset.state === "concept") {
    resetDownstreamAfterConceptApproval(asset.characterId);
  }
  if (asset.state === "idle") {
    for (const state of ["run", "attack", "hit", "death"]) {
      db.prepare("UPDATE states SET status='planned', updated_at=? WHERE character_id=? AND state=? AND status LIKE 'blocked_%'")
        .run(now(), asset.characterId, state);
    }
  }

  syncCharacterWorkflow(asset.characterId);
  persistCatalogFromDb();
  return hydrateAsset(db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId));
}

function itemIconPrompt(item, instruction, referenceCount = 0) {
  return [
    ITEM_ICON_BASE_PROMPT,
    "Create exactly one complete item object, centered inside a square canvas with a generous transparent safe margin of at least 48 pixels on every side.",
    "The object must be fully visible, not cropped, with no ground plane, cast shadow, checkerboard, border, watermark, UI, hand, character or extra objects.",
    "Use crisp readable shapes, controlled edges and a coherent medieval fantasy RPG icon rendering. The transparent background must be real alpha, not a black, white or checkerboard fill.",
    `Item key: ${item.itemKey}. Name: ${item.name}. Class: ${item.itemClass || "shared"}. Family: ${item.family || "shared"}. Slot: ${item.slot || "item"}. Phase range: ${item.phaseRange || "-"}. Effect: ${item.effect || "none"}.`,
    `Visual design from the catalog: ${item.visualPrompt || "Use a simple readable design appropriate to the item name and slot."}`,
    instruction ? `User correction or additional direction: ${instruction}` : "Generate the first production version of this icon.",
    referenceCount ? `Attached images are STYLE ONLY references. Copy rendering language, outline, palette discipline and material readability, never their characters or objects.` : "No character identity is needed; this is an isolated item icon.",
  ].join("\n");
}

function localItemIconRecord(itemKey) {
  const row = db.prepare("SELECT * FROM item_icons WHERE item_key = ?").get(itemKey);
  return row ? hydrateItemIcon(row) : null;
}

async function remoteItemIconRecord(itemKey) {
  const row = assertSupabase(await supabase.from("item_icons").select("*").eq("item_key", itemKey).maybeSingle());
  return row ? hydrateItemIcon(row) : null;
}

async function localPathForRemoteItemIcon(item) {
  if (item.path && existsSync(safeResolve(item.path))) return item.path;
  if (!item.storagePath) return null;
  return downloadStorageFile(
    item.storageBucket || SUPABASE_BUCKET,
    item.storagePath,
    `.cache/supabase/${item.storagePath}`,
  );
}

function itemIconReferencePathsLocal(referenceIds) {
  if (!Array.isArray(referenceIds) || !referenceIds.length) return [];
  const placeholders = referenceIds.map(() => "?").join(",");
  return db.prepare(`SELECT * FROM references_gallery WHERE id IN (${placeholders}) AND active = 1`)
    .all(...referenceIds.map(Number))
    .map(hydrateReference)
    .map((reference) => reference.path)
    .filter((path) => path && existsSync(safeResolve(path)));
}

async function itemIconReferencePathsSupabase(referenceIds) {
  const references = await remoteReferencesByIds(referenceIds || []);
  const paths = [];
  for (const reference of references) {
    if (reference.path && existsSync(safeResolve(reference.path))) paths.push(reference.path);
    else if (reference.storagePath) {
      paths.push(await downloadStorageFile(
        reference.storageBucket || SUPABASE_BUCKET,
        reference.storagePath,
        `.cache/supabase/${reference.storagePath}`,
      ));
    }
  }
  return paths;
}

function prepareItemIcon(input, output) {
  const result = runPython([
    "art-pipeline/tools/prepare_item_icon.py",
    "--input", input,
    "--output", output,
    "--canvas-size", ITEM_ICON_CANVAS_SIZE,
    "--min-margin", String(ITEM_ICON_MIN_MARGIN),
    "--background-tolerance", String(SPRITE_BACKGROUND_TOLERANCE),
    "--contour-radius", String(Math.min(1, SPRITE_CONTOUR_RADIUS)),
    "--background-color", SPRITE_BACKGROUND_COLOR,
  ]);
  if (result.code !== 0) throw new Error(`Prepare icon failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function runItemIconValidation(input, outputDir) {
  const result = runPython([
    "art-pipeline/tools/validate_item_icon.py",
    "--input", input,
    "--output-dir", outputDir,
    "--min-margin", String(Math.max(32, ITEM_ICON_MIN_MARGIN - 8)),
  ]);
  const reportMatch = result.stdout.match(/\{[\s\S]*\}\s*$/);
  if (!reportMatch) throw new Error(`Icon validation did not return JSON. ${result.stderr || result.stdout}`);
  return JSON.parse(reportMatch[0]);
}

function itemIconTechnicalIssue(validation) {
  return validation?.warnings?.join("; ") || "Falha na validacao tecnica do icone.";
}

function itemIconPaths(itemKey, jobId, remote = false) {
  const root = packageSlug(itemKey);
  if (remote) {
    return {
      raw: `.cache/supabase/item-icons/${root}/job-${jobId}-raw.png`,
      output: `.cache/supabase/item-icons/${root}/job-${jobId}.png`,
      reportDir: `.cache/supabase/item-icons/${root}/validation-${jobId}`,
    };
  }
  return {
    raw: `art-pipeline/item-icons/${root}/job-${jobId}-raw.png`,
    output: `art-pipeline/item-icons/${root}/job-${jobId}.png`,
    reportDir: `art-pipeline/item-icons/${root}/validation-${jobId}`,
  };
}

function createItemIconJobPayload(item, instruction, prompt, sourceItemKey) {
  return {
    itemKey: item.itemKey,
    status: "queued",
    instruction,
    prompt,
    sourceItemKey: sourceItemKey || null,
  };
}

async function createItemIconGenerationLocal(body) {
  const itemKey = String(body.itemKey || "").trim();
  const item = localItemIconRecord(itemKey);
  if (!item) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  const instruction = String(body.instruction || "").trim();
  const sourceItemKey = String(body.sourceItemKey || "").trim() || null;
  const sourceItem = sourceItemKey ? localItemIconRecord(sourceItemKey) : null;
  const sourcePath = sourceItem?.path && existsSync(safeResolve(sourceItem.path)) ? sourceItem.path : null;
  const referencePaths = itemIconReferencePathsLocal(body.referenceIds || []);
  const prompt = itemIconPrompt(item, instruction, referencePaths.length);
  const jobId = insertItemIconJobLocal(createItemIconJobPayload(item, instruction, prompt, sourceItemKey));
  updateItemIconLocal(itemKey, { status: "generating" });

  if (!process.env.OPENAI_API_KEY) {
    updateItemIconJobLocal(jobId, { status: "awaiting_api_key", error: "OPENAI_API_KEY is not configured." });
    updateItemIconLocal(itemKey, { status: item.status });
    return hydrateItemIconJob(db.prepare("SELECT * FROM item_icon_jobs WHERE id = ?").get(jobId));
  }

  updateItemIconJobLocal(jobId, { status: "running" });
  try {
    const imagePaths = [...(sourcePath ? [sourcePath] : []), ...referencePaths];
    const imageBuffer = await callOpenAIImage({ prompt, imagePaths, size: ITEM_ICON_GENERATION_SIZE });
    const paths = itemIconPaths(itemKey, jobId);
    mkdirSync(resolve(safeResolve(paths.raw), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(paths.output), ".."), { recursive: true });
    writeFileSync(safeResolve(paths.raw), imageBuffer);
    prepareItemIcon(paths.raw, paths.output);
    const lockPalette = shouldLockPalette(instruction, sourcePath);
    if (lockPalette) lockSpritePalette(paths.output, sourcePath);
    const validation = runItemIconValidation(paths.output, paths.reportDir);
    const technicalPass = Boolean(validation.pass);
    const status = technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed";
    updateItemIconLocal(itemKey, {
      status,
      version: item.version + 1,
      path: paths.output,
      rawPath: paths.raw,
      validationReport: validation.outputs?.report || null,
      notes: `Gerado pelo job ${jobId}.${lockPalette ? " Paleta preservada da versao anterior." : ""}`,
    });
    updateItemIconJobLocal(jobId, {
      status,
      outputPath: paths.output,
      rawOutputPath: paths.raw,
      validationReport: validation.outputs?.report || null,
      error: technicalPass ? null : itemIconTechnicalIssue(validation),
    });
  } catch (error) {
    updateItemIconLocal(itemKey, { status: "failed" });
    updateItemIconJobLocal(jobId, { status: "failed", error: error.message });
  }
  return hydrateItemIconJob(db.prepare("SELECT * FROM item_icon_jobs WHERE id = ?").get(jobId));
}

async function createItemIconGenerationSupabase(body) {
  const itemKey = String(body.itemKey || "").trim();
  const item = await remoteItemIconRecord(itemKey);
  if (!item) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  const instruction = String(body.instruction || "").trim();
  const sourceItemKey = String(body.sourceItemKey || "").trim() || null;
  const sourceItem = sourceItemKey ? await remoteItemIconRecord(sourceItemKey) : null;
  const sourcePath = sourceItem ? await localPathForRemoteItemIcon(sourceItem) : null;
  const referencePaths = await itemIconReferencePathsSupabase(body.referenceIds || []);
  const prompt = itemIconPrompt(item, instruction, referencePaths.length);
  const jobId = await insertItemIconJobSupabase(createItemIconJobPayload(item, instruction, prompt, sourceItemKey));
  await updateItemIconSupabase(itemKey, { status: "generating" });

  if (!process.env.OPENAI_API_KEY) {
    await updateItemIconJobSupabase(jobId, { status: "awaiting_api_key", error: "OPENAI_API_KEY is not configured." });
    await updateItemIconSupabase(itemKey, { status: item.status });
    return hydrateItemIconJob(assertSupabase(await supabase.from("item_icon_jobs").select("*").eq("id", jobId).single()));
  }

  await updateItemIconJobSupabase(jobId, { status: "running" });
  try {
    const imageBuffer = await callOpenAIImage({
      prompt,
      imagePaths: [...(sourcePath ? [sourcePath] : []), ...referencePaths],
      size: ITEM_ICON_GENERATION_SIZE,
    });
    const paths = itemIconPaths(itemKey, jobId, true);
    mkdirSync(resolve(safeResolve(paths.raw), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(paths.output), ".."), { recursive: true });
    writeFileSync(safeResolve(paths.raw), imageBuffer);
    prepareItemIcon(paths.raw, paths.output);
    const lockPalette = shouldLockPalette(instruction, sourcePath);
    if (lockPalette) lockSpritePalette(paths.output, sourcePath);
    const validation = runItemIconValidation(paths.output, paths.reportDir);
    const technicalPass = Boolean(validation.pass);
    const status = technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed";
    const mainStorage = await uploadLocalFile(paths.output, `item-icons/${packageSlug(itemKey)}/job-${jobId}.png`);
    const rawStorage = await uploadLocalFile(paths.raw, `item-icons/${packageSlug(itemKey)}/raw/job-${jobId}.png`);
    const reportStorage = validation.outputs?.report
      ? await uploadLocalFile(validation.outputs.report, `item-icons/${packageSlug(itemKey)}/reports/job-${jobId}.json`)
      : null;
    await updateItemIconSupabase(itemKey, {
      status,
      version: item.version + 1,
      path: paths.output,
      storageBucket: mainStorage.storageBucket,
      storagePath: mainStorage.storagePath,
      publicUrl: mainStorage.publicUrl,
      rawPath: rawStorage.storagePath,
      validationReport: reportStorage?.storagePath || null,
      notes: `Gerado pelo job ${jobId}.${lockPalette ? " Paleta preservada da versao anterior." : ""}`,
    });
    await updateItemIconJobSupabase(jobId, {
      status,
      outputPath: mainStorage.storagePath,
      rawOutputPath: rawStorage.storagePath,
      validationReport: reportStorage?.storagePath || null,
      error: technicalPass ? null : itemIconTechnicalIssue(validation),
    });
  } catch (error) {
    await updateItemIconSupabase(itemKey, { status: "failed" });
    await updateItemIconJobSupabase(jobId, { status: "failed", error: error.message });
  }
  return hydrateItemIconJob(assertSupabase(await supabase.from("item_icon_jobs").select("*").eq("id", jobId).single()));
}

async function validateItemIconLocal(itemKey) {
  const item = localItemIconRecord(itemKey);
  if (!item) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  if (!item.path || !existsSync(safeResolve(item.path))) throw Object.assign(new Error("Arquivo do icone nao encontrado."), { statusCode: 400 });
  const validation = runItemIconValidation(item.path, `art-pipeline/item-icons/${packageSlug(itemKey)}/manual-validation`);
  await updateItemIconLocal(itemKey, {
    status: validation.pass ? "technical_pass_pending_visual_approval" : "validation_failed",
    validationReport: validation.outputs?.report || item.validationReport,
  });
  return validation;
}

async function validateItemIconSupabase(itemKey) {
  const item = await remoteItemIconRecord(itemKey);
  if (!item) throw Object.assign(new Error("Item icon not found."), { statusCode: 404 });
  const localPath = await localPathForRemoteItemIcon(item);
  if (!localPath) throw Object.assign(new Error("Arquivo do icone nao esta disponivel no Storage."), { statusCode: 400 });
  const validation = runItemIconValidation(localPath, `.cache/supabase/item-icons/${packageSlug(itemKey)}/manual-validation`);
  const report = validation.outputs?.report
    ? await uploadLocalFile(validation.outputs.report, `item-icons/${packageSlug(itemKey)}/reports/manual.json`)
    : null;
  await updateItemIconSupabase(itemKey, {
    status: validation.pass ? "technical_pass_pending_visual_approval" : "validation_failed",
    validationReport: report?.storagePath || item.validationReport,
  });
  return validation;
}

async function approveItemIconLocal(itemKey, allowValidationFailure = false) {
  const validation = await validateItemIconLocal(itemKey);
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`Icone falhou na validacao: ${itemIconTechnicalIssue(validation)}`), { statusCode: 400 });
  }
  return updateItemIconLocal(itemKey, {
    status: "approved",
    notes: allowValidationFailure ? "Aprovado manualmente apesar da falha tecnica." : localItemIconRecord(itemKey).notes,
  });
}

async function approveItemIconSupabase(itemKey, allowValidationFailure = false) {
  const validation = await validateItemIconSupabase(itemKey);
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`Icone falhou na validacao: ${itemIconTechnicalIssue(validation)}`), { statusCode: 400 });
  }
  const item = await remoteItemIconRecord(itemKey);
  return updateItemIconSupabase(itemKey, {
    status: "approved",
    notes: allowValidationFailure ? "Aprovado manualmente apesar da falha tecnica." : item.notes,
  });
}

function localSkillVfxRecord(skillKey) {
  const row = db.prepare("SELECT * FROM skill_vfx WHERE skill_key = ?").get(skillKey);
  return row ? hydrateSkillVfx(row) : null;
}

async function remoteSkillVfxRecord(skillKey) {
  const row = assertSupabase(await supabase.from("skill_vfx").select("*").eq("skill_key", skillKey).maybeSingle());
  return row ? hydrateSkillVfx(row) : null;
}

async function localPathForRemoteSkillVfx(skill) {
  if (skill.path && existsSync(safeResolve(skill.path))) return skill.path;
  if (!skill.storagePath) return null;
  return downloadStorageFile(
    skill.storageBucket || SUPABASE_BUCKET,
    skill.storagePath,
    `.cache/supabase/${skill.storagePath}`,
  );
}

function skillVfxPaths(skillKey, jobId, remote = false) {
  const root = packageSlug(skillKey);
  const base = remote ? `.cache/supabase/skill-vfx/${root}` : `art-pipeline/skills-vfx/${root}`;
  return {
    raw: `${base}/job-${jobId}-raw.png`,
    output: `${base}/job-${jobId}.png`,
    reportDir: `${base}/validation-${jobId}`,
  };
}

function skillVfxPrompt(skill, instruction, referenceCount = 0) {
  const config = skillVfxConfig(skill);
  return [
    SKILL_VFX_BASE_PROMPT,
    `Crie exatamente uma sprite sheet de VFX com grade ${config.grid}, ${config.frameCount} frame(s), cada celula medindo ${config.frameSize}. A ordem dos frames deve ser da esquerda para a direita e de cima para baixo.`,
    "Cada frame deve conter um unico efeito completo, com todos os pixels visiveis dentro da propria celula, sem tocar ou atravessar bordas de celulas vizinhas. Fundo deve ser alpha transparente real, sem preto, branco, tabuleiro, linhas de grade, moldura, texto, UI, personagem, mao, chao ou objeto extra.",
    "Use formas pixel art nítidas, contorno controlado, poucos tons bem hierarquizados e leitura forte em 128x128. Mantenha o centro de massa do efeito consistente entre os frames e reserve margem transparente segura em cada celula.",
    `Skill key: ${skill.skillKey}. Nome: ${skill.name}. Classe: ${skill.skillClass || "shared"}. Familia: ${skill.family || "shared"}. Tipo de VFX: ${skill.vfxType || "magical effect"}. Elemento: ${skill.element || "arcane"}. Alvo: ${skill.target || "enemy"}. FPS: ${config.fps}.`,
    `Progressao visual: os primeiros frames devem apresentar antecipacao/carga, os frames centrais o pico do efeito e os frames finais a dissipacao, impacto ou recovery, conforme o tipo de VFX.`,
    `Descricao visual do catalogo: ${skill.visualPrompt || "efeito magico legivel e consistente com a classe da skill"}.`,
    instruction ? `Correcao ou direcao adicional do usuario: ${instruction}` : "Gere a primeira versao de producao desta skill.",
    referenceCount ? "As imagens anexadas sao referencias SOMENTE de estilo. Copie linguagem de pixel art, disciplina de paleta, contorno e leitura de materiais, nunca personagens, cenarios ou objetos especificos." : "O efeito deve existir isolado, sem identidade de personagem.",
  ].join("\n");
}

function prepareSkillVfx(input, output, skill) {
  const config = skillVfxConfig(skill);
  const result = runPython([
    "art-pipeline/tools/prepare_vfx_sheet.py",
    "--input", input,
    "--output", output,
    "--canvas-size", config.frameSize,
    "--frames", String(config.frameCount),
    "--grid", config.grid,
    "--min-margin", String(SKILL_VFX_MIN_MARGIN),
    "--background-tolerance", String(SPRITE_BACKGROUND_TOLERANCE),
    "--contour-radius", "1",
    "--background-color", SPRITE_BACKGROUND_COLOR,
  ]);
  if (result.code !== 0) throw new Error(`Prepare VFX failed: ${result.stderr || result.stdout}`);
  return { ...result, warning: prepareWarningFromResult(result) };
}

function runSkillVfxValidation(input, outputDir, skill) {
  const config = skillVfxConfig(skill);
  const result = runPython([
    "art-pipeline/tools/validate_sprite_asset.py",
    "--input", input,
    "--entity", skill.skillKey,
    "--state", "vfx",
    "--frame-size", config.frameSize,
    "--runtime-size", "128x128",
    "--fps", String(config.fps),
    "--expected-frames", String(config.frameCount),
    "--min-margin", String(SKILL_VFX_MIN_MARGIN),
    "--skip-feet-baseline",
    "--output-dir", outputDir,
  ]);
  const reportMatch = result.stdout.match(/\{[\s\S]*\}\s*$/);
  if (!reportMatch) throw new Error(`VFX validation did not return JSON. ${result.stderr || result.stdout}`);
  return JSON.parse(reportMatch[0]);
}

function skillVfxTechnicalIssue(validation, prepareWarning = null) {
  return [prepareWarning, validation?.failures?.join("; "), validation?.warnings?.join("; ")]
    .filter(Boolean)
    .join(" ") || "Falha na validacao tecnica do VFX.";
}

function createSkillVfxJobPayload(skill, instruction, prompt, sourceSkillKey) {
  return {
    skillKey: skill.skillKey,
    status: "queued",
    instruction,
    prompt,
    sourceSkillKey: sourceSkillKey || null,
  };
}

function persistSkillVfxResult(skill, jobId, paths, validation, prepareWarning, lockPalette) {
  const technicalPass = Boolean(validation.pass) && !prepareWarning;
  const status = technicalPass ? "technical_pass_pending_visual_approval" : "validation_failed";
  const outputs = validation.outputs || {};
  const changes = {
    status,
    version: skill.version + 1,
    path: paths.output,
    rawPath: paths.raw,
    validationReport: outputs.report || null,
    contactSheet: outputs.contactSheet || null,
    animatedPreview: outputs.animatedPreviewUpscaled || outputs.animatedPreview || null,
    runtimeSheet: outputs.runtimeSheet || null,
    notes: `Gerado pelo job ${jobId}.${prepareWarning ? ` Prepare warning: ${prepareWarning}` : ""}${lockPalette ? " Paleta preservada da versao anterior." : ""}`,
  };
  return { technicalPass, status, changes, error: technicalPass ? null : skillVfxTechnicalIssue(validation, prepareWarning) };
}

async function createSkillVfxGenerationLocal(body) {
  const skillKey = String(body.skillKey || "").trim();
  const skill = localSkillVfxRecord(skillKey);
  if (!skill) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  const instruction = String(body.instruction || "").trim();
  const sourceSkillKey = String(body.sourceSkillKey || "").trim() || null;
  const sourceSkill = sourceSkillKey ? localSkillVfxRecord(sourceSkillKey) : null;
  const sourcePath = sourceSkill?.path && existsSync(safeResolve(sourceSkill.path)) ? sourceSkill.path : null;
  const referencePaths = itemIconReferencePathsLocal(body.referenceIds || []);
  const prompt = skillVfxPrompt(skill, instruction, referencePaths.length);
  const jobId = insertSkillVfxJobLocal(createSkillVfxJobPayload(skill, instruction, prompt, sourceSkillKey));
  updateSkillVfxLocal(skillKey, { status: "generating" });

  if (!process.env.OPENAI_API_KEY) {
    updateSkillVfxJobLocal(jobId, { status: "awaiting_api_key", error: "OPENAI_API_KEY is not configured." });
    updateSkillVfxLocal(skillKey, { status: skill.status });
    return hydrateSkillVfxJob(db.prepare("SELECT * FROM skill_vfx_jobs WHERE id = ?").get(jobId));
  }

  updateSkillVfxJobLocal(jobId, { status: "running" });
  try {
    const imageBuffer = await callOpenAIImage({
      prompt,
      imagePaths: [...(sourcePath ? [sourcePath] : []), ...referencePaths],
      size: SKILL_VFX_GENERATION_SIZE,
    });
    const paths = skillVfxPaths(skillKey, jobId);
    mkdirSync(resolve(safeResolve(paths.raw), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(paths.output), ".."), { recursive: true });
    writeFileSync(safeResolve(paths.raw), imageBuffer);
    const prepare = prepareSkillVfx(paths.raw, paths.output, skill);
    const lockPalette = shouldLockPalette(instruction, sourcePath);
    if (lockPalette) lockSpritePalette(paths.output, sourcePath);
    const validation = runSkillVfxValidation(paths.output, paths.reportDir, skill);
    const result = persistSkillVfxResult(skill, jobId, paths, validation, prepare.warning, lockPalette);
    updateSkillVfxLocal(skillKey, result.changes);
    updateSkillVfxJobLocal(jobId, {
      status: result.status,
      outputPath: paths.output,
      rawOutputPath: paths.raw,
      validationReport: validation.outputs?.report || null,
      error: result.error,
    });
  } catch (error) {
    updateSkillVfxLocal(skillKey, { status: "failed" });
    updateSkillVfxJobLocal(jobId, { status: "failed", error: error.message });
  }
  return hydrateSkillVfxJob(db.prepare("SELECT * FROM skill_vfx_jobs WHERE id = ?").get(jobId));
}

async function createSkillVfxGenerationSupabase(body) {
  const skillKey = String(body.skillKey || "").trim();
  const skill = await remoteSkillVfxRecord(skillKey);
  if (!skill) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  const instruction = String(body.instruction || "").trim();
  const sourceSkillKey = String(body.sourceSkillKey || "").trim() || null;
  const sourceSkill = sourceSkillKey ? await remoteSkillVfxRecord(sourceSkillKey) : null;
  const sourcePath = sourceSkill ? await localPathForRemoteSkillVfx(sourceSkill) : null;
  const referencePaths = await itemIconReferencePathsSupabase(body.referenceIds || []);
  const prompt = skillVfxPrompt(skill, instruction, referencePaths.length);
  const jobId = await insertSkillVfxJobSupabase(createSkillVfxJobPayload(skill, instruction, prompt, sourceSkillKey));
  await updateSkillVfxSupabase(skillKey, { status: "generating" });

  if (!process.env.OPENAI_API_KEY) {
    await updateSkillVfxJobSupabase(jobId, { status: "awaiting_api_key", error: "OPENAI_API_KEY is not configured." });
    await updateSkillVfxSupabase(skillKey, { status: skill.status });
    return hydrateSkillVfxJob(assertSupabase(await supabase.from("skill_vfx_jobs").select("*").eq("id", jobId).single()));
  }

  await updateSkillVfxJobSupabase(jobId, { status: "running" });
  try {
    const imageBuffer = await callOpenAIImage({
      prompt,
      imagePaths: [...(sourcePath ? [sourcePath] : []), ...referencePaths],
      size: SKILL_VFX_GENERATION_SIZE,
    });
    const paths = skillVfxPaths(skillKey, jobId, true);
    mkdirSync(resolve(safeResolve(paths.raw), ".."), { recursive: true });
    mkdirSync(resolve(safeResolve(paths.output), ".."), { recursive: true });
    writeFileSync(safeResolve(paths.raw), imageBuffer);
    const prepare = prepareSkillVfx(paths.raw, paths.output, skill);
    const lockPalette = shouldLockPalette(instruction, sourcePath);
    if (lockPalette) lockSpritePalette(paths.output, sourcePath);
    const validation = runSkillVfxValidation(paths.output, paths.reportDir, skill);
    const result = persistSkillVfxResult(skill, jobId, paths, validation, prepare.warning, lockPalette);
    const outputs = validation.outputs || {};
    const mainStorage = await uploadLocalFile(paths.output, `skill-vfx/${packageSlug(skillKey)}/job-${jobId}.png`);
    const rawStorage = await uploadLocalFile(paths.raw, `skill-vfx/${packageSlug(skillKey)}/raw/job-${jobId}.png`);
    const reportStorage = outputs.report
      ? await uploadLocalFile(outputs.report, `skill-vfx/${packageSlug(skillKey)}/reports/job-${jobId}.json`)
      : null;
    const contactStorage = outputs.contactSheet
      ? await uploadLocalFile(outputs.contactSheet, `skill-vfx/${packageSlug(skillKey)}/previews/job-${jobId}-contact.png`)
      : null;
    const animatedStorage = (outputs.animatedPreviewUpscaled || outputs.animatedPreview)
      ? await uploadLocalFile(outputs.animatedPreviewUpscaled || outputs.animatedPreview, `skill-vfx/${packageSlug(skillKey)}/previews/job-${jobId}.gif`)
      : null;
    const runtimeStorage = outputs.runtimeSheet
      ? await uploadLocalFile(outputs.runtimeSheet, `skill-vfx/${packageSlug(skillKey)}/runtime/job-${jobId}.png`)
      : null;
    await updateSkillVfxSupabase(skillKey, {
      ...result.changes,
      path: paths.output,
      storageBucket: mainStorage.storageBucket,
      storagePath: mainStorage.storagePath,
      publicUrl: mainStorage.publicUrl,
      rawPath: rawStorage.storagePath,
      validationReport: reportStorage?.storagePath || null,
      contactSheet: contactStorage?.storagePath || null,
      animatedPreview: animatedStorage?.storagePath || null,
      runtimeSheet: runtimeStorage?.storagePath || null,
    });
    await updateSkillVfxJobSupabase(jobId, {
      status: result.status,
      outputPath: mainStorage.storagePath,
      rawOutputPath: rawStorage.storagePath,
      validationReport: reportStorage?.storagePath || null,
      error: result.error,
    });
  } catch (error) {
    await updateSkillVfxSupabase(skillKey, { status: "failed" });
    await updateSkillVfxJobSupabase(jobId, { status: "failed", error: error.message });
  }
  return hydrateSkillVfxJob(assertSupabase(await supabase.from("skill_vfx_jobs").select("*").eq("id", jobId).single()));
}

async function validateSkillVfxLocal(skillKey) {
  const skill = localSkillVfxRecord(skillKey);
  if (!skill) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  if (!skill.path || !existsSync(safeResolve(skill.path))) throw Object.assign(new Error("Arquivo do VFX nao encontrado."), { statusCode: 400 });
  const validation = runSkillVfxValidation(skill.path, `art-pipeline/skills-vfx/${packageSlug(skillKey)}/manual-validation`, skill);
  await updateSkillVfxLocal(skillKey, {
    status: validation.pass ? "technical_pass_pending_visual_approval" : "validation_failed",
    validationReport: validation.outputs?.report || skill.validationReport,
    contactSheet: validation.outputs?.contactSheet || skill.contactSheet,
    animatedPreview: validation.outputs?.animatedPreviewUpscaled || validation.outputs?.animatedPreview || skill.animatedPreview,
    runtimeSheet: validation.outputs?.runtimeSheet || skill.runtimeSheet,
  });
  return validation;
}

async function validateSkillVfxSupabase(skillKey) {
  const skill = await remoteSkillVfxRecord(skillKey);
  if (!skill) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  const localPath = await localPathForRemoteSkillVfx(skill);
  if (!localPath) throw Object.assign(new Error("Arquivo do VFX nao esta disponivel no Storage."), { statusCode: 400 });
  const validation = runSkillVfxValidation(localPath, `.cache/supabase/skill-vfx/${packageSlug(skillKey)}/manual-validation`, skill);
  const outputs = validation.outputs || {};
  const uploaded = await uploadValidationOutputs(validation, `skill-vfx/${packageSlug(skillKey)}/manual-validation`);
  await updateSkillVfxSupabase(skillKey, {
    status: validation.pass ? "technical_pass_pending_visual_approval" : "validation_failed",
    validationReport: uploaded.report || skill.validationReport,
    contactSheet: uploaded.contactSheet || skill.contactSheet,
    animatedPreview: uploaded.animatedPreviewUpscaled || uploaded.animatedPreview || skill.animatedPreview,
    runtimeSheet: uploaded.runtimeSheet || skill.runtimeSheet,
  });
  return validation;
}

async function approveSkillVfxLocal(skillKey, allowValidationFailure = false) {
  const validation = await validateSkillVfxLocal(skillKey);
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`VFX falhou na validacao: ${skillVfxTechnicalIssue(validation)}`), { statusCode: 400 });
  }
  return updateSkillVfxLocal(skillKey, {
    status: "approved",
    notes: allowValidationFailure ? "Aprovado manualmente apesar da falha tecnica." : localSkillVfxRecord(skillKey).notes,
  });
}

async function approveSkillVfxSupabase(skillKey, allowValidationFailure = false) {
  const validation = await validateSkillVfxSupabase(skillKey);
  if (!validation.pass && !allowValidationFailure) {
    throw Object.assign(new Error(`VFX falhou na validacao: ${skillVfxTechnicalIssue(validation)}`), { statusCode: 400 });
  }
  const skill = await remoteSkillVfxRecord(skillKey);
  return updateSkillVfxSupabase(skillKey, {
    status: "approved",
    notes: allowValidationFailure ? "Aprovado manualmente apesar da falha tecnica." : skill.notes,
  });
}

const SKILL_VFX_CSV_COLUMNS = [
  "skill_key",
  "nome",
  "classe",
  "familia",
  "tipo",
  "elemento",
  "alvo",
  "frames",
  "fps",
  "grade",
  "tamanho_frame",
  "prompt_visual",
  "status",
  "version",
  "sprite_file",
  "runtime_file",
  "preview_file",
  "validation_report_file",
];

function skillVfxExportMetadata(skill) {
  return {
    skillKey: skill.skillKey,
    name: skill.name,
    skillClass: skill.skillClass,
    family: skill.family,
    vfxType: skill.vfxType,
    element: skill.element,
    target: skill.target,
    frameCount: skill.frameCount,
    fps: skill.fps,
    grid: skill.grid,
    frameSize: skill.frameSize,
    visualPrompt: skill.visualPrompt,
    status: skill.status,
    version: skill.version,
    notes: skill.notes,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  };
}

async function localPathForSkillVfxResource(skill, field, cacheName) {
  const storageValue = field === "path" ? (skill.storagePath || skill[field]) : skill[field];
  const localPath = existingLocalPath(skill[field]);
  if (localPath || !storageValue || !shouldUseSupabase()) return localPath;
  try {
    return await downloadStorageFile(
      skill.storageBucket || SUPABASE_BUCKET,
      storageValue,
      storageCachePath(`skill-vfx-${skill.skillKey}`, cacheName || storageValue),
    );
  } catch {
    return null;
  }
}

async function getSkillVfxExportRecords() {
  if (shouldUseSupabase()) {
    await seedSupabaseFromLocalIfEmpty();
    const rows = assertSupabase(await supabase.from("skill_vfx").select("*").order("family").order("skill_class").order("skill_key"));
    return { backend: "supabase", skills: rows.map(hydrateSkillVfx) };
  }
  return {
    backend: "sqlite",
    skills: db.prepare("SELECT * FROM skill_vfx ORDER BY family, skill_class, skill_key").all().map(hydrateSkillVfx),
  };
}

async function buildSkillVfxExportSpec() {
  const { backend, skills } = await getSkillVfxExportRecords();
  const usedSlugs = new Set();
  const exportSkills = [];
  for (const [index, skill] of skills.entries()) {
    const baseSlug = packageSlug(skill.skillKey, `skill-${index + 1}`);
    let slug = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }
    usedSlugs.add(slug);
    const spritePath = await localPathForSkillVfxResource(skill, "path", `${slug}/sheet-master.png`);
    const runtimePath = await localPathForSkillVfxResource(skill, "runtimeSheet", `${slug}/sheet-runtime.png`);
    const previewPath = await localPathForSkillVfxResource(skill, "animatedPreview", `${slug}/preview.gif`);
    const contactPath = await localPathForSkillVfxResource(skill, "contactSheet", `${slug}/contact.png`);
    const reportPath = await localPathForSkillVfxResource(skill, "validationReport", `${slug}/validation.json`);
    const rawPath = await localPathForSkillVfxResource(skill, "rawPath", `${slug}/raw.png`);
    const metadata = skillVfxExportMetadata(skill);
    exportSkills.push({
      ...metadata,
      sprite: spritePath ? { file: `sprites/${slug}/sheet-master.png`, downloadPath: `/api/skill-vfx/${encodeURIComponent(skill.skillKey)}/download` } : null,
      runtimeSprite: runtimePath ? { file: `sprites/${slug}/sheet-runtime.png` } : null,
      preview: previewPath ? { file: `sprites/${slug}/preview.gif` } : null,
      contactSheet: contactPath ? { file: `sprites/${slug}/contact.png` } : null,
      validationReport: reportPath ? { file: `validation/${slug}.json` } : null,
      rawSource: rawPath ? { file: `raw/${slug}.png` } : null,
      localPath: spritePath,
      runtimeLocalPath: runtimePath,
      previewLocalPath: previewPath,
      contactLocalPath: contactPath,
      validationReportLocalPath: reportPath,
      rawLocalPath: rawPath,
    });
  }
  return {
    schemaVersion: 1,
    packageType: "dream-path-skill-vfx",
    exportedAt: now(),
    backend,
    spriteFormat: { defaultFrameSize: SKILL_VFX_DEFAULT_FRAME_SIZE, runtimeFrameSize: "128x128", format: "png", background: "transparent", layout: "horizontal runtime sheet" },
    csvColumns: SKILL_VFX_CSV_COLUMNS,
    skills: exportSkills,
    missingSkills: exportSkills.filter((skill) => !skill.sprite).map((skill) => ({ skillKey: skill.skillKey, name: skill.name, status: skill.status })),
  };
}

function publicSkillVfxExportManifest(spec) {
  return {
    schemaVersion: spec.schemaVersion,
    packageType: spec.packageType,
    exportedAt: spec.exportedAt,
    backend: spec.backend,
    spriteFormat: spec.spriteFormat,
    csvColumns: spec.csvColumns,
    package: {
      zipPath: "/api/skill-vfx/export.zip",
      manifestPath: "/api/skill-vfx/export-manifest",
      spritesPath: "/api/skill-vfx/{skillKey}/download",
      spritesFolder: "sprites",
    },
    skills: spec.skills.map(({ localPath, runtimeLocalPath, previewLocalPath, contactLocalPath, validationReportLocalPath, rawLocalPath, ...skill }) => ({
      ...skill,
      sprite: skill.sprite ? { ...skill.sprite, downloadUrl: skill.sprite.downloadPath } : null,
    })),
    missingSkills: spec.missingSkills,
  };
}

async function createSkillVfxExportPackage() {
  const spec = await buildSkillVfxExportSpec();
  const exportDir = join(".cache", "exports", "skill-vfx");
  const specPath = join(exportDir, "package-spec.json");
  const outputPath = join(exportDir, "dream-path-skill-vfx.zip");
  writeJson(safeResolve(specPath), spec);
  const result = runPython([
    "art-pipeline/tools/export_skill_vfx_package.py",
    "--spec", specPath,
    "--output", outputPath,
  ]);
  if (result.code !== 0) {
    throw Object.assign(new Error(`Falha ao montar pacote de VFX: ${result.stderr || result.stdout}`), { statusCode: 500 });
  }
  return { spec, outputPath, filename: "dream-path-skill-vfx.zip" };
}

async function skillVfxFileForDownload(skillKey) {
  const skill = shouldUseSupabase() ? await remoteSkillVfxRecord(skillKey) : localSkillVfxRecord(skillKey);
  if (!skill) throw Object.assign(new Error("Skill VFX not found."), { statusCode: 404 });
  const localPath = shouldUseSupabase()
    ? await localPathForSkillVfxResource(skill, "path", `${packageSlug(skillKey)}/sheet-master.png`)
    : existingLocalPath(skill.path);
  if (!localPath) throw Object.assign(new Error("Arquivo do VFX nao encontrado."), { statusCode: 404 });
  return { skill, localPath };
}

function persistCatalogFromDb() {
  const catalogPath = join(ROOT, "art-pipeline", "catalog", "monsters.json");
  const characters = db.prepare("SELECT * FROM characters ORDER BY family, first_stage, id").all().map(hydrateCharacter);
  const states = db.prepare("SELECT * FROM states ORDER BY character_id, state").all().map(hydrateState);
  const references = db.prepare("SELECT * FROM references_gallery ORDER BY id").all().map(hydrateReference);

  const catalog = {
    schemaVersion: 1,
    exportedFrom: "data/sprite-pipeline.sqlite",
    exportedAt: now(),
    monsters: characters.map((character) => {
      const characterStates = Object.fromEntries(
        states
          .filter((state) => state.characterId === character.id)
          .map((state) => [
            state.state,
            {
              path: state.path,
              status: state.status,
              version: state.version,
              frames: state.frames,
              fps: state.fps,
              validationReport: state.validationReport,
              contactSheet: state.contactSheet,
              animatedPreview: state.animatedPreview,
              notes: state.notes,
            },
          ]),
      );
      return {
        id: character.id,
        displayName: character.displayName,
        family: character.family,
        role: character.role,
        tier: character.tier,
        firstStage: character.firstStage,
        facing: character.facing,
        masterFrame: character.masterFrame,
        runtimeFrame: character.runtimeFrame,
        palette: character.palette,
        silhouette: character.silhouette,
        outfit: character.outfit,
        weapon: character.weapon,
        canonicalReference: characterStates.idle?.status === "approved" ? characterStates.idle?.path : null,
        auxiliaryReferences: references
          .filter((reference) => !reference.characterId || reference.characterId === character.id)
          .map((reference) => ({
            title: reference.title,
            path: reference.path,
            kind: reference.kind,
            priority: reference.priority,
            classification: reference.classification,
            active: reference.active,
            notes: reference.notes,
          })),
        states: characterStates,
        approvalStatus: character.approvalStatus,
        version: character.version,
      };
    }),
  };
  writeJson(catalogPath, catalog);
}

async function persistCatalogFromSupabase() {
  if (!isSupabaseEnabled()) {
    persistCatalogFromDb();
    return;
  }

  const catalogPath = join(ROOT, "art-pipeline", "catalog", "monsters.json");
  const characters = assertSupabase(await supabase.from("characters").select("*").order("family").order("first_stage").order("id")).map(hydrateCharacter);
  const states = assertSupabase(await supabase.from("states").select("*").order("character_id").order("state")).map(hydrateState);
  const references = assertSupabase(await supabase.from("references_gallery").select("*").order("id")).map(hydrateReference);

  const catalog = {
    schemaVersion: 1,
    exportedFrom: "supabase",
    exportedAt: now(),
    supabase: {
      url: SUPABASE_URL,
      bucket: SUPABASE_BUCKET,
      storagePublic: SUPABASE_STORAGE_PUBLIC,
    },
    monsters: characters.map((character) => {
      const characterStates = Object.fromEntries(
        states
          .filter((state) => state.characterId === character.id)
          .map((state) => [
            state.state,
            {
              path: state.path,
              storageBucket: state.storageBucket,
              storagePath: state.storagePath,
              publicUrl: state.publicUrl,
              status: state.status,
              version: state.version,
              frames: state.frames,
              fps: state.fps,
              validationReport: state.validationReport,
              contactSheet: state.contactSheet,
              animatedPreview: state.animatedPreview,
              notes: state.notes,
            },
          ]),
      );
      return {
        id: character.id,
        displayName: character.displayName,
        family: character.family,
        role: character.role,
        tier: character.tier,
        firstStage: character.firstStage,
        facing: character.facing,
        masterFrame: character.masterFrame,
        runtimeFrame: character.runtimeFrame,
        palette: character.palette,
        silhouette: character.silhouette,
        outfit: character.outfit,
        weapon: character.weapon,
        canonicalReference: characterStates.idle?.status === "approved"
          ? characterStates.idle?.storagePath || characterStates.idle?.path
          : null,
        auxiliaryReferences: references
          .filter((reference) => !reference.characterId || reference.characterId === character.id)
          .map((reference) => ({
            title: reference.title,
            path: reference.path,
            storageBucket: reference.storageBucket,
            storagePath: reference.storagePath,
            publicUrl: reference.publicUrl,
            kind: reference.kind,
            priority: reference.priority,
            classification: reference.classification,
            active: reference.active,
            notes: reference.notes,
          })),
        states: characterStates,
        approvalStatus: character.approvalStatus,
        version: character.version,
      };
    }),
  };
  writeJson(catalogPath, catalog);
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/bootstrap") {
    if (!isSupabaseEnabled()) scanReferences();
    sendJson(res, 200, await getDashboard());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/characters/template.csv") {
    sendCsv(res, "modelo-personagens-dream-path.csv", characterTemplateCsv());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/item-icons/template.csv") {
    sendCsv(res, "modelo-item-icons-dream-path.csv", itemIconTemplateCsv());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/item-icons/export-manifest") {
    const spec = await buildItemIconExportSpec();
    sendJson(res, 200, publicItemIconExportManifest(spec));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/item-icons/export.zip") {
    const packageResult = await createItemIconExportPackage();
    sendDownload(
      res,
      packageResult.filename,
      "application/zip",
      readFileSync(safeResolve(packageResult.outputPath)),
    );
    return;
  }

  const itemIconDownload = url.pathname.match(/^\/api\/item-icons\/([^/]+)\/download$/);
  if (req.method === "GET" && itemIconDownload) {
    const { item, localPath } = await itemIconFileForDownload(decodeURIComponent(itemIconDownload[1]));
    sendDownload(
      res,
      `${packageSlug(item.itemKey, "item-icon")}.png`,
      "image/png",
      readFileSync(safeResolve(localPath)),
    );
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/item-icons/import-csv") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await importItemIconsFromCsvSupabase(body.csv)
      : importItemIconsFromCsv(body.csv));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/item-icons/generate") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await createItemIconGenerationSupabase(body)
      : await createItemIconGenerationLocal(body));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/item-icons/validate") {
    const body = await parseBody(req);
    const itemKey = String(body.itemKey || "").trim();
    sendJson(res, 200, shouldUseSupabase()
      ? await validateItemIconSupabase(itemKey)
      : await validateItemIconLocal(itemKey));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/item-icons/approve") {
    const body = await parseBody(req);
    const itemKey = String(body.itemKey || "").trim();
    sendJson(res, 200, shouldUseSupabase()
      ? await approveItemIconSupabase(itemKey, body.allowValidationFailure === true)
      : await approveItemIconLocal(itemKey, body.allowValidationFailure === true));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/skill-vfx/template.csv") {
    sendCsv(res, "modelo-skill-vfx-dream-path.csv", skillVfxTemplateCsv());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/skill-vfx/export-manifest") {
    const spec = await buildSkillVfxExportSpec();
    sendJson(res, 200, publicSkillVfxExportManifest(spec));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/skill-vfx/export.zip") {
    const packageResult = await createSkillVfxExportPackage();
    sendDownload(
      res,
      packageResult.filename,
      "application/zip",
      readFileSync(safeResolve(packageResult.outputPath)),
    );
    return;
  }

  const skillVfxDownload = url.pathname.match(/^\/api\/skill-vfx\/([^/]+)\/download$/);
  if (req.method === "GET" && skillVfxDownload) {
    const { skill, localPath } = await skillVfxFileForDownload(decodeURIComponent(skillVfxDownload[1]));
    sendDownload(
      res,
      `${packageSlug(skill.skillKey, "skill-vfx")}.png`,
      "image/png",
      readFileSync(safeResolve(localPath)),
    );
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skill-vfx/import-csv") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await importSkillVfxFromCsvSupabase(body.csv)
      : importSkillVfxFromCsv(body.csv));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skill-vfx/generate") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await createSkillVfxGenerationSupabase(body)
      : await createSkillVfxGenerationLocal(body));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skill-vfx/validate") {
    const body = await parseBody(req);
    const skillKey = String(body.skillKey || "").trim();
    sendJson(res, 200, shouldUseSupabase()
      ? await validateSkillVfxSupabase(skillKey)
      : await validateSkillVfxLocal(skillKey));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skill-vfx/approve") {
    const body = await parseBody(req);
    const skillKey = String(body.skillKey || "").trim();
    sendJson(res, 200, shouldUseSupabase()
      ? await approveSkillVfxSupabase(skillKey, body.allowValidationFailure === true)
      : await approveSkillVfxLocal(skillKey, body.allowValidationFailure === true));
    return;
  }

  const characterExportZip = url.pathname.match(/^\/api\/characters\/([^/]+)\/export\.zip$/);
  if (req.method === "GET" && characterExportZip) {
    const include = url.searchParams.get("include") === "all" ? "all" : "approved";
    const packageResult = await createCharacterExportPackage(decodeURIComponent(characterExportZip[1]), include);
    sendDownload(
      res,
      packageResult.filename,
      "application/zip",
      readFileSync(safeResolve(packageResult.outputPath)),
    );
    return;
  }

  const characterExportManifest = url.pathname.match(/^\/api\/characters\/([^/]+)\/export-manifest$/);
  if (req.method === "GET" && characterExportManifest) {
    const include = url.searchParams.get("include") === "all" ? "all" : "approved";
    const spec = await buildCharacterExportSpec(decodeURIComponent(characterExportManifest[1]), include);
    sendJson(res, 200, publicExportManifest(spec));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/characters") {
    sendJson(res, 201, shouldUseSupabase()
      ? await createCharacterSupabase(await parseBody(req))
      : createCharacter(await parseBody(req)));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/characters/import-csv") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await importCharactersFromCsvSupabase(body.csv)
      : importCharactersFromCsv(body.csv));
    return;
  }

  const characterPatch = url.pathname.match(/^\/api\/characters\/([^/]+)$/);
  if (req.method === "PATCH" && characterPatch) {
    sendJson(res, 200, shouldUseSupabase()
      ? await updateCharacterSupabase(decodeURIComponent(characterPatch[1]), await parseBody(req))
      : updateCharacter(decodeURIComponent(characterPatch[1]), await parseBody(req)));
    return;
  }

  if (req.method === "DELETE" && characterPatch) {
    sendJson(res, 200, shouldUseSupabase()
      ? await deleteCharacterSupabase(decodeURIComponent(characterPatch[1]))
      : deleteCharacter(decodeURIComponent(characterPatch[1])));
    return;
  }

  const characterSendReferences = url.pathname.match(/^\/api\/characters\/([^/]+)\/send-to-references$/);
  if (req.method === "POST" && characterSendReferences) {
    sendJson(res, 200, shouldUseSupabase()
      ? await sendCharacterToReferencesSupabase(decodeURIComponent(characterSendReferences[1]))
      : sendCharacterToReferences(decodeURIComponent(characterSendReferences[1])));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/references") {
    sendJson(res, 201, shouldUseSupabase()
      ? await createReferenceSupabase(await parseBody(req))
      : createReference(await parseBody(req)));
    return;
  }

  const slowAssetPreview = url.pathname.match(/^\/api\/assets\/(\d+)\/preview-slow\.gif$/);
  if (req.method === "GET" && slowAssetPreview) {
    const requestedFps = Number.parseInt(url.searchParams.get("fps") || "2", 10);
    const fps = Number.isFinite(requestedFps) ? Math.min(8, Math.max(1, requestedFps)) : 2;
    const outputPath = await createSlowAssetPreview(Number(slowAssetPreview[1]), fps);
    serveFile(res, safeResolve(outputPath));
    return;
  }

  const referencePatch = url.pathname.match(/^\/api\/references\/(\d+)$/);
  if (req.method === "PATCH" && referencePatch) {
    sendJson(res, 200, shouldUseSupabase()
      ? await updateReferenceSupabase(Number(referencePatch[1]), await parseBody(req))
      : updateReference(Number(referencePatch[1]), await parseBody(req)));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/generation") {
    sendJson(res, 200, shouldUseSupabase()
      ? await createGenerationSupabase(await parseBody(req))
      : await createGeneration(await parseBody(req)));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/assets/validate") {
    const body = await parseBody(req);
    sendJson(res, 200, shouldUseSupabase()
      ? await validateAssetSupabase(Number(body.assetId))
      : validateAsset(Number(body.assetId)));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/assets/approve") {
    const body = await parseBody(req);
    const allowValidationFailure = body.allowValidationFailure === true;
    sendJson(res, 200, shouldUseSupabase()
      ? await approveAssetSupabase(Number(body.assetId), allowValidationFailure)
      : approveAsset(Number(body.assetId), allowValidationFailure));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/supabase/migrate-local") {
    if (!isSupabaseEnabled()) {
      sendJson(res, 400, { error: "SUPABASE_URL e SUPABASE_SECRET_KEY precisam estar configuradas." });
      return;
    }
    sendJson(res, 200, await syncLocalToSupabase());
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sync-catalog") {
    if (shouldUseSupabase()) {
      await persistCatalogFromSupabase();
    } else {
      persistCatalogFromDb();
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: "API route not found." });
}

function handleMedia(res, url) {
  const path = url.searchParams.get("path");
  if (!path) {
    sendText(res, 400, "Missing path.");
    return;
  }
  serveFile(res, safeResolve(path));
}

function handleStatic(req, res, url) {
  let pathName = decodeURIComponent(url.pathname);
  if (pathName === "/") pathName = "/index.html";
  const filePath = safeResolve(join("public", pathName));
  if (!filePath.startsWith(join(ROOT, "public"))) {
    sendText(res, 400, "Bad request");
    return;
  }
  if (!existsSync(filePath) && extname(filePath) === "") {
    serveFile(res, join(ROOT, "public", "index.html"));
    return;
  }
  serveFile(res, filePath);
}

ensureSchema();
seedFromCatalog();
scanReferences();
dedupeReferences();
syncAllCharacterWorkflows();

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (url.pathname === "/media") {
      handleMedia(res, url);
      return;
    }
    handleStatic(req, res, url);
  } catch (error) {
    sendJson(res, error.statusCode || 500, { error: error.message || "Internal error" });
  }
});

server.listen(PORT, () => {
  console.log(`Sprite pipeline UI running at http://localhost:${PORT}`);
  console.log(`Database: ${pathToFileURL(DB_PATH).href}`);
});
