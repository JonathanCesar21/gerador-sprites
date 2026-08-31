const state = {
  data: null,
  view: "dashboard",
  selectedCharacterId: null,
  reviewState: "idle",
  busy: false,
  pendingDeleteCharacterId: null,
  editingCharacterId: null,
  correctionAssetId: null,
  selectedItemKey: null,
  iconFilters: { query: "", itemClass: "", family: "", slot: "" },
  selectedSkillKey: null,
  skillVfxFilters: { query: "", skillClass: "", family: "", vfxType: "", element: "" },
  pendingGeneration: null,
  operation: null,
};

const app = document.querySelector("#app");
const viewTitle = document.querySelector("#viewTitle");
const viewSubtitle = document.querySelector("#viewSubtitle");
const characterSelect = document.querySelector("#characterSelect");
const apiStatus = document.querySelector("#apiStatus");
const apiLabel = document.querySelector("#apiLabel");
const refreshButton = document.querySelector("#refreshButton");

const stateOrder = ["concept", "idle", "run", "attack", "hit", "death"];
const stateSpecs = {
  concept: { frames: 1, fps: 1, sourceState: null, description: "conceito visual" },
  idle: { frames: 4, fps: 8, sourceState: "concept", description: "idle em loop" },
  run: { frames: 6, fps: 12, sourceState: "idle", description: "corrida" },
  attack: { frames: 6, fps: 12, sourceState: "idle", description: "ataque" },
  hit: { frames: 3, fps: 12, sourceState: "idle", description: "reacao de dano" },
  death: { frames: 6, fps: 10, sourceState: "idle", description: "morte" },
};

function mediaUrl(path) {
  return `/media?path=${encodeURIComponent(path)}`;
}

function imageUrl(resource, fallbackPath = null) {
  if (resource?.url) return resource.url;
  if (resource?.animatedPreviewUrl) return resource.animatedPreviewUrl;
  const path = fallbackPath || resource?.path || resource;
  return path ? mediaUrl(path) : "";
}

function badgeClass(status = "") {
  if (status.includes("approved") || status === "technical_pass_pending_visual_approval") return "ok";
  if (status.includes("fail") || status.includes("error")) return "fail";
  return "pending";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function disabledAttr(condition) {
  return condition ? "disabled" : "";
}

function spinnerLabel(active, label, activeLabel = label) {
  return active
    ? `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(activeLabel)}</span>`
    : escapeHtml(label);
}

function readableJobError(error) {
  if (!error) return "";
  const raw = String(error).trim();
  try {
    const payload = JSON.parse(raw);
    const detail = payload?.error || payload;
    const code = detail?.code || "";
    const type = detail?.type || "";
    if (code === "credit_balance_exhausted" || type === "insufficient_quota") {
      return "Sem creditos na conta da API OpenAI. Adicione creditos em platform.openai.com/settings/organization/billing.";
    }
    const message = detail?.message || detail?.error_description || raw;
    return [message, code ? `(${code})` : ""].filter(Boolean).join(" ");
  } catch {
    return raw;
  }
}

function isQuotaError(error) {
  const message = readableJobError(error).toLowerCase();
  return message.includes("credit_balance_exhausted")
    || message.includes("insufficient_quota")
    || message.includes("sem creditos na conta");
}

function isBatchBlockingError(error) {
  const message = readableJobError(error).toLowerCase();
  return isQuotaError(error)
    || message.includes("not configured")
    || message.includes("nao esta configurada");
}

function operationMatches(type, id = null) {
  if (state.operation?.type !== type) return false;
  if (id === null) return true;
  return String(state.operation?.id) === String(id);
}

function selectedCharacter() {
  return state.data?.characters.find((character) => character.id === state.selectedCharacterId) || state.data?.characters[0];
}

function statesFor(characterId) {
  return state.data.states.filter((item) => item.characterId === characterId)
    .sort((a, b) => stateOrder.indexOf(a.state) - stateOrder.indexOf(b.state));
}

function assetsFor(characterId, selectedState = null) {
  return state.data.assets.filter((asset) => {
    if (asset.characterId !== characterId) return false;
    return !selectedState || asset.state === selectedState;
  });
}

function messagesFor(characterId, selectedState) {
  return state.data.messages.filter((message) => message.character_id === characterId && message.state === selectedState);
}

function jobsFor(characterId, selectedState) {
  return state.data.jobs.filter((job) => job.characterId === characterId && job.state === selectedState);
}

function activeReferenceIds(characterId) {
  return state.data.references
    .filter((reference) => reference.active && (!reference.characterId || reference.characterId === characterId))
    .map((reference) => reference.id);
}

function itemIcons() {
  return state.data?.itemIcons || [];
}

function itemIconJobs(itemKey) {
  return (state.data?.itemIconJobs || []).filter((job) => job.itemKey === itemKey);
}

function skillVfxItems() {
  return state.data?.skillVfx || [];
}

function skillVfxJobs(skillKey) {
  return (state.data?.skillVfxJobs || []).filter((job) => job.skillKey === skillKey);
}

function selectedSkillVfx() {
  return skillVfxItems().find((skill) => skill.skillKey === state.selectedSkillKey) || skillVfxItems()[0] || null;
}

function skillVfxUrl(skill) {
  return skill?.vfxUrl || skill?.url || (skill?.path ? mediaUrl(skill.path) : "");
}

function selectedItemIcon() {
  return itemIcons().find((item) => item.itemKey === state.selectedItemKey) || itemIcons()[0] || null;
}

function itemIconUrl(item) {
  return item?.iconUrl || item?.url || (item?.path ? mediaUrl(item.path) : "");
}

function stateRecord(character, stateName) {
  return statesFor(character.id).find((item) => item.state === stateName) || {
    characterId: character.id,
    state: stateName,
    status: "planned",
  };
}

function isStateApproved(character, stateName) {
  const status = stateRecord(character, stateName).status;
  if (stateName === "concept" && stateRecord(character, "idle").status === "approved") return true;
  return status === "approved";
}

function stateBlockReason(character, stateName) {
  const sourceState = stateSpecs[stateName]?.sourceState;
  if (!sourceState) return "";
  if (isStateApproved(character, sourceState)) return "";
  return `Aprove ${sourceState} antes de gerar ${stateName}.`;
}

function canGenerateState(character, stateName) {
  return !stateBlockReason(character, stateName);
}

function latestAssetForState(characterId, stateName) {
  return assetsFor(characterId, stateName)[0] || null;
}

function latestReviewableAsset(characterId, stateName) {
  return assetsFor(characterId, stateName).find((asset) => asset.status === "technical_pass_pending_visual_approval")
    || latestAssetForState(characterId, stateName);
}

function hasExportableAssets(characterId) {
  const approvedStates = new Set(
    statesFor(characterId)
      .filter((item) => item.status === "approved")
      .map((item) => item.state),
  );
  return assetsFor(characterId).some((asset) => asset.status === "approved" && approvedStates.has(asset.state))
    || statesFor(characterId).some((item) => item.status === "approved" && (item.path || item.storagePath));
}

function renderExportCharacterButton(character, className = "small-button") {
  const exportable = hasExportableAssets(character.id);
  const active = operationMatches("export_character", character.id);
  const disabled = state.busy || !exportable;
  const title = exportable
    ? "Baixa um ZIP com references, states e a pasta do personagem pronta para src/assets."
    : "Aprove ao menos um asset antes de exportar.";
  return `<button class="${className}" data-export-character="${escapeHtml(character.id)}" ${disabledAttr(disabled)} title="${escapeHtml(title)}">${spinnerLabel(active, "Exportar pacote", "Exportando...")}</button>`;
}

function selectedCorrectionAsset(assets) {
  if (state.correctionAssetId) {
    const selected = assets.find((asset) => String(asset.id) === String(state.correctionAssetId));
    if (selected) return selected;
  }
  return assets[0] || null;
}

function isPendingGeneration(characterId, stateName) {
  return state.pendingGeneration?.characterId === characterId && state.pendingGeneration?.stateName === stateName;
}

function nextWorkflowStep(character) {
  for (const stateName of stateOrder) {
    if (stateName === "concept" && isStateApproved(character, "concept")) continue;
    const item = stateRecord(character, stateName);
    if (item.status === "approved") continue;
    if (item.status === "technical_pass_pending_visual_approval") {
      return { stateName, action: "review", label: `Aprovar ${stateName}` };
    }
    if (item.status === "validation_failed") {
      return { stateName, action: "review", label: `Corrigir ${stateName}` };
    }
    if (!canGenerateState(character, stateName)) {
      return { stateName, action: "blocked", label: stateBlockReason(character, stateName) };
    }
    return { stateName, action: "generate", label: `Gerar ${stateName}` };
  }
  return { stateName: null, action: "done", label: "Enviar para referencias" };
}

function defaultGenerationInstruction(character, stateName) {
  const spec = stateSpecs[stateName];
  return [
    `Gerar ${stateName} de ${character.displayName}.`,
    `Entregar ${spec.frames} frame(s), ${spec.fps} FPS, mantendo o personagem consistente com catalogo e referencias aprovadas.`,
    `Silhueta: ${character.silhouette || "-"}.`,
    `Roupa: ${character.outfit || "-"}.`,
    `Arma: ${character.weapon || "-"}.`,
    `Objetivo: ${spec.description}.`,
  ].join("\n");
}

function supabaseNotice() {
  const status = state.data?.api?.supabaseStatus;
  if (status === "missing_url") {
    return `<div class="notice" style="margin-bottom:14px">SUPABASE_SECRET_KEY foi configurada, mas falta SUPABASE_URL no .env. Enquanto isso, o app continua usando SQLite local.</div>`;
  }
  if (status === "schema_missing") {
    return `<div class="notice" style="margin-bottom:14px">Supabase conectado, mas o schema ainda nao existe. Rode <span class="path">supabase/schema.sql</span> no SQL Editor do Supabase; ate la, o app continua usando SQLite local.</div>`;
  }
  if (status === "auth_error") {
    return `<div class="notice" style="margin-bottom:14px">Supabase retornou erro de autenticacao. Confira a secret key no .env; o app continua usando SQLite local.</div>`;
  }
  if (status === "connection_error") {
    return `<div class="notice" style="margin-bottom:14px">Supabase retornou erro de conexao. O app continua usando SQLite local.</div>`;
  }
  return "";
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "Erro na requisicao.");
  return payload;
}

function filenameFromDisposition(disposition, fallback) {
  const match = String(disposition || "").match(/filename="?([^";]+)"?/i);
  return match?.[1] || fallback;
}

async function downloadCharacterPackage(characterId) {
  const response = await fetch(`/api/characters/${encodeURIComponent(characterId)}/export.zip`);
  if (!response.ok) {
    let message = "Falha ao exportar pacote.";
    try {
      message = (await response.json()).error || message;
    } catch {
      message = await response.text() || message;
    }
    throw new Error(message);
  }

  const blob = await response.blob();
  const filename = filenameFromDisposition(
    response.headers.get("Content-Disposition"),
    `${characterId}-sprite-package.zip`,
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser time to start the download before releasing the blob URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function downloadItemIconPackage() {
  const response = await fetch("/api/item-icons/export.zip");
  if (!response.ok) {
    let message = "Falha ao exportar pacote de icones.";
    try {
      message = (await response.json()).error || message;
    } catch {
      message = await response.text() || message;
    }
    throw new Error(message);
  }

  const blob = await response.blob();
  const filename = filenameFromDisposition(
    response.headers.get("Content-Disposition"),
    "dream-path-item-icons.zip",
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function downloadSkillVfxPackage() {
  const response = await fetch("/api/skill-vfx/export.zip");
  if (!response.ok) {
    let message = "Falha ao exportar pacote de VFX.";
    try {
      message = (await response.json()).error || message;
    } catch {
      message = await response.text() || message;
    }
    throw new Error(message);
  }
  const blob = await response.blob();
  const filename = filenameFromDisposition(
    response.headers.get("Content-Disposition"),
    "dream-path-skill-vfx.zip",
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function refreshData() {
  state.data = await api("/api/bootstrap");
  if (!state.selectedCharacterId && state.data.characters[0]) {
    state.selectedCharacterId = state.data.characters[0].id;
  }
  if (!state.selectedItemKey && state.data.itemIcons?.[0]) {
    state.selectedItemKey = state.data.itemIcons[0].itemKey;
  }
  if (!state.selectedSkillKey && state.data.skillVfx?.[0]) {
    state.selectedSkillKey = state.data.skillVfx[0].skillKey;
  }
  renderShell();
  render();
}

async function load() {
  await refreshData();
}

function renderShell() {
  apiStatus.classList.toggle("enabled", state.data.api.imageGenerationEnabled);
  const backend = state.data.api.backend === "supabase" ? "Supabase" : "SQLite";
  apiLabel.textContent = state.data.api.supabaseStatus === "missing_url"
    ? "Supabase URL pendente"
    : state.data.api.supabaseStatus === "schema_missing"
    ? "Supabase schema pendente"
    : state.data.api.supabaseStatus === "auth_error"
    ? "Supabase auth erro"
    : state.data.api.supabaseStatus === "connection_error"
    ? "Supabase conexao erro"
    : state.data.api.imageGenerationEnabled
    ? `${backend} + OpenAI (${state.data.api.imageModel})`
    : `${backend} + OpenAI sem chave`;

  refreshButton.disabled = state.busy;
  refreshButton.innerHTML = spinnerLabel(operationMatches("refresh"), "Atualizar", "Atualizando...");

  characterSelect.innerHTML = state.data.characters.map((character) => `
    <option value="${escapeHtml(character.id)}" ${character.id === state.selectedCharacterId ? "selected" : ""}>
      ${escapeHtml(character.displayName)}
    </option>
  `).join("");
  characterSelect.hidden = state.view === "icons" || state.view === "skill-vfx";
}

function setTitle(title, subtitle = "") {
  viewTitle.textContent = title;
  viewSubtitle.textContent = subtitle;
}

function render() {
  document.querySelectorAll(".nav-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
  });
  if (state.view === "dashboard") renderDashboard();
  if (state.view === "characters") renderCharacters();
  if (state.view === "review") renderReview();
  if (state.view === "references") renderReferences();
  if (state.view === "jobs") renderJobs();
  if (state.view === "icons") renderItemIcons();
  if (state.view === "skill-vfx") renderSkillVfx();
  app.toggleAttribute("aria-busy", state.busy);
  if (state.operation) {
    app.insertAdjacentHTML("afterbegin", renderOperationNotice(state.operation));
  }
  renderModal();
}

function renderModal() {
  document.querySelector("#modalRoot")?.remove();
  if (!state.pendingDeleteCharacterId) return;
  const character = state.data.characters.find((item) => item.id === state.pendingDeleteCharacterId);
  if (!character) return;
  const assets = assetsFor(character.id);
  const characterStates = statesFor(character.id);
  const jobs = state.data.jobs.filter((job) => job.characterId === character.id);
  const deleting = operationMatches("delete_character", character.id);
  const modal = document.createElement("div");
  modal.id = "modalRoot";
  modal.className = "modal-backdrop";
  modal.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="deleteCharacterTitle">
      <div class="modal-head">
        <h2 id="deleteCharacterTitle">Remover personagem</h2>
      </div>
      <div class="modal-body">
        <p>Remover <strong>${escapeHtml(character.displayName)}</strong> da lista de personagens?</p>
        <p class="muted">Estados, assets no banco, jobs e mensagens desse personagem serão removidos. Referências globais já enviadas para a galeria serão preservadas.</p>
        <div class="delete-summary">
          <span><strong>${characterStates.length}</strong> estados</span>
          <span><strong>${assets.length}</strong> assets</span>
          <span><strong>${jobs.length}</strong> jobs recentes</span>
        </div>
      </div>
      <div class="modal-actions">
        <button class="button secondary" data-cancel-delete ${disabledAttr(deleting)}>Cancelar</button>
        <button class="button danger" data-confirm-delete-character="${escapeHtml(character.id)}" ${disabledAttr(deleting)}>${spinnerLabel(deleting, "Remover", "Removendo...")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
}

function renderDashboard() {
  const character = selectedCharacter();
  if (!character) {
    setTitle("Painel", "Sem personagens cadastrados");
    app.innerHTML = `<div class="empty">Importe um CSV ou crie um personagem manualmente.</div>`;
    return;
  }
  const assets = assetsFor(character.id);
  const characterStates = statesFor(character.id);
  const refs = state.data.references.filter((reference) => reference.active);
  setTitle("Painel", `${character.displayName} - ${character.nextAction}`);
  app.innerHTML = `
    ${supabaseNotice()}
    <div class="grid three">
      <div class="metric"><span>Personagens</span><strong>${state.data.characters.length}</strong></div>
      <div class="metric"><span>Assets aprovados</span><strong>${state.data.assets.filter((asset) => asset.status === "approved").length}</strong></div>
      <div class="metric"><span>Referencias ativas</span><strong>${refs.length}</strong></div>
    </div>
    <div class="grid two" style="margin-top:14px">
      <section class="panel">
        <div class="panel-head">
          <h2>${escapeHtml(character.displayName)}</h2>
          <div class="inline-controls">
            <span class="pill ${badgeClass(character.approvalStatus)}">${escapeHtml(character.approvalStatus)}</span>
            ${renderExportCharacterButton(character, "small-button primary")}
          </div>
        </div>
        <div class="panel-body table-wrap">
          <table>
            <thead><tr><th>Estado</th><th>Status</th><th>Frames</th><th>Preview</th><th>Arquivo</th><th>Acoes</th></tr></thead>
            <tbody>
              ${characterStates.map((item) => `
                <tr>
                  <td>${escapeHtml(item.state)}</td>
                  <td><span class="pill ${badgeClass(item.status)}">${escapeHtml(item.status)}</span></td>
                  <td>${item.frames || "-"} / ${stateSpecs[item.state]?.frames || "-"}</td>
                  <td>${item.animatedPreview || item.animatedPreviewUrl ? `<a class="path" href="${item.animatedPreviewUrl || mediaUrl(item.animatedPreview)}" target="_blank">abrir</a>` : "-"}</td>
                  <td class="path">${escapeHtml(item.storagePath || item.path || "-")}</td>
                  <td>${renderStateActions(character, item)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Assets recentes</h2><button class="small-button" data-go="review">Revisao</button></div>
        <div class="panel-body asset-grid">
          ${assets.slice(0, 4).map(renderAssetCard).join("") || `<div class="empty">Sem assets.</div>`}
        </div>
      </section>
    </div>
    <section class="panel" style="margin-top:14px">
      <div class="panel-head"><h2>Fila de producao</h2><span class="pill">${state.data.api.database}</span></div>
      <div class="panel-body table-wrap">
        ${renderCharactersTable()}
      </div>
    </section>
  `;
}

function renderCharacters() {
  const editingCharacter = state.data.characters.find((character) => character.id === state.editingCharacterId) || null;
  const formId = editingCharacter ? "editCharacterForm" : "newCharacterForm";
  const tierValue = editingCharacter?.tier || "common";
  const tierOptions = ["base", "especializacao", "common", "elite", "boss"];
  if (tierValue && !tierOptions.includes(tierValue)) tierOptions.push(tierValue);
  setTitle("Personagens", "Catalogo local e proximos alvos de producao");
  app.innerHTML = `
    ${supabaseNotice()}
    <div class="grid two">
      <section class="panel">
        <div class="panel-head">
          <h2>Lista</h2>
          <div class="inline-controls">
            <a class="small-button" href="/api/characters/template.csv" download="modelo-personagens-dream-path.csv">Exportar modelo</a>
            <button class="small-button" data-import-csv ${disabledAttr(state.busy)}>Importar CSV</button>
            ${state.data.api.backend === "supabase" ? `<button class="small-button primary" data-migrate-supabase ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("migrate_supabase"), "Migrar local", "Migrando...")}</button>` : ""}
            <button class="small-button" data-sync-catalog ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("sync_catalog"), "Sincronizar JSON", "Sincronizando...")}</button>
          </div>
        </div>
        <input id="characterCsvInput" type="file" accept=".csv,text/csv" hidden>
        <div class="panel-body table-wrap">${renderCharactersTable()}</div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h2>${editingCharacter ? "Editar personagem" : "Novo personagem"}</h2>
          ${editingCharacter ? `<button class="small-button" type="button" data-cancel-edit ${disabledAttr(state.busy)}>Cancelar</button>` : ""}
        </div>
        <form id="${formId}" class="panel-body form-grid"${editingCharacter ? ` data-character-id="${escapeHtml(editingCharacter.id)}"` : ""}>
          <div class="field"><label>Nome</label><input name="displayName" required value="${escapeHtml(editingCharacter?.displayName || "")}"></div>
          <div class="field"><label>ID tecnico</label><input name="id" value="${escapeHtml(editingCharacter?.id || "")}" ${editingCharacter ? "readonly" : ""}></div>
          <div class="field"><label>Familia</label><input name="family" value="${escapeHtml(editingCharacter?.family || "goblins")}"></div>
          <div class="field"><label>Funcao</label><input name="role" value="${escapeHtml(editingCharacter?.role || "melee")}"></div>
          <div class="field"><label>Tier</label><select name="tier">${tierOptions.map((option) => `<option value="${escapeHtml(option)}" ${option === tierValue ? "selected" : ""}>${escapeHtml(option)}</option>`).join("")}</select></div>
          <div class="field"><label>Estagio</label><input name="firstStage" type="number" min="1" value="${escapeHtml(editingCharacter?.firstStage || 1)}"></div>
          <div class="field"><label>Direcao</label><select name="facing"><option value="right" ${editingCharacter?.facing !== "left" ? "selected" : ""}>right</option><option value="left" ${editingCharacter?.facing === "left" ? "selected" : ""}>left</option></select></div>
          <div class="field"><label>Frame mestre</label><input name="masterFrame" value="${escapeHtml(editingCharacter?.masterFrame || "256x256")}"></div>
          <div class="field wide"><label>Silhueta</label><textarea name="silhouette">${escapeHtml(editingCharacter?.silhouette || "")}</textarea></div>
          <div class="field wide"><label>Roupa</label><input name="outfit" value="${escapeHtml(editingCharacter?.outfit || "")}"></div>
          <div class="field wide"><label>Arma</label><input name="weapon" value="${escapeHtml(editingCharacter?.weapon || "")}"></div>
          <div class="wide"><button class="button" type="submit" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches(editingCharacter ? "update_character" : "create_character", editingCharacter?.id), editingCharacter ? "Salvar alteracoes" : "Criar", editingCharacter ? "Salvando..." : "Criando...")}</button></div>
        </form>
      </section>
    </div>
  `;
}

function renderCharactersTable() {
  return `
    <table>
      <thead><tr><th>Personagem</th><th>Tipo</th><th>Familia</th><th>Role</th><th>Status</th><th>Proximo</th><th>Acoes</th></tr></thead>
      <tbody>
        ${state.data.characters.map((character) => `
          <tr>
            <td><strong>${escapeHtml(character.displayName)}</strong><div class="path">${escapeHtml(character.id)}</div></td>
            <td><span class="pill ${character.entityType === "hero" ? "ok" : "pending"}">${escapeHtml(character.entityType || "monster")}</span></td>
            <td>${escapeHtml(character.family || "-")}</td>
            <td>${escapeHtml(character.role || "-")}</td>
            <td><span class="pill ${badgeClass(character.approvalStatus)}">${escapeHtml(character.approvalStatus)}</span></td>
            <td>${escapeHtml(character.nextAction || "-")}</td>
            <td>
              <div class="inline-controls">
                <button class="small-button" data-select-character="${escapeHtml(character.id)}">Abrir</button>
                <button class="small-button" data-edit-character="${escapeHtml(character.id)}">Editar</button>
                <button class="small-button primary" data-continue-character="${escapeHtml(character.id)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("continue_character", character.id), "Continuar", "Carregando...")}</button>
                ${renderExportCharacterButton(character)}
                <button class="small-button primary" data-send-character-references="${escapeHtml(character.id)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("send_references", character.id), "Enviar para referencias", "Enviando...")}</button>
                <button class="small-button danger" data-delete-character="${escapeHtml(character.id)}" ${disabledAttr(state.busy)}>Remover</button>
              </div>
            </td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

function renderStateActions(character, item) {
  const blockedReason = stateBlockReason(character, item.state);
  const reviewableAsset = latestReviewableAsset(character.id, item.state);
  const effectiveApproved = item.status === "approved" || (item.state === "concept" && isStateApproved(character, "concept"));
  const canGenerate = !blockedReason && !effectiveApproved;
  const generateLabel = reviewableAsset ? "Refazer" : "Gerar";
  return `
    <div class="inline-controls">
      ${canGenerate
        ? `<button class="small-button primary" data-generate-state="${escapeHtml(item.state)}" ${disabledAttr(state.busy)}>${spinnerLabel(isPendingGeneration(character.id, item.state), generateLabel, "Gerando...")}</button>`
        : `<button class="small-button" disabled title="${escapeHtml(blockedReason || "Estado aprovado")}">${effectiveApproved ? "Aprovado" : "Bloqueado"}</button>`}
      ${reviewableAsset ? `<button class="small-button" data-open-review-state="${escapeHtml(item.state)}">Revisar</button>` : ""}
      ${reviewableAsset?.status === "technical_pass_pending_visual_approval"
        ? `<button class="small-button primary" data-approve-asset="${escapeHtml(reviewableAsset.id)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_asset", reviewableAsset.id), "Aprovar", "Aprovando...")}</button>`
        : ""}
    </div>
  `;
}

function renderGenerationNotice(pendingGeneration) {
  return `
    <div class="generation-banner">
      <span class="spinner" aria-hidden="true"></span>
      <strong>Geracao em andamento</strong>
      <span>${escapeHtml(pendingGeneration.label)}. A tela esta atualizando automaticamente; a IA pode levar alguns minutos.</span>
    </div>
  `;
}

function renderOperationNotice(operation) {
  return `
    <div class="operation-banner">
      <span class="spinner" aria-hidden="true"></span>
      <strong>${escapeHtml(operation.label)}</strong>
      ${operation.detail ? `<span>${escapeHtml(operation.detail)}</span>` : ""}
    </div>
  `;
}

function renderStateJobs(jobs) {
  if (!jobs.length) return "";
  return `
    <div class="job-list">
      ${jobs.slice(0, 4).map((job) => `
        <div class="job-row">
          <span>#${escapeHtml(job.id)}</span>
          <span class="pill ${badgeClass(job.status)}">${escapeHtml(job.status)}</span>
          <span>${escapeHtml(job.instruction || "-")}</span>
          ${job.outputPath ? `<span class="path">${escapeHtml(job.outputPath)}</span>` : ""}
          ${job.error ? `<span class="job-error">${escapeHtml(job.error)}</span>` : ""}
        </div>
      `).join("")}
    </div>
  `;
}

function renderValidationNotice(currentState, jobs) {
  if (currentState.status !== "validation_failed") return "";
  const failedJob = jobs.find((job) => job.status === "validation_failed" && job.error);
  const detail = failedJob?.error || "A ultima geracao nao atingiu a escala aparente padrao.";
  return `
    <div class="notice action-notice">
      <strong>Validacao tecnica reprovada</strong>
      <span>${escapeHtml(detail)}</span>
      <span>Voce pode gerar novamente ou aceitar este asset manualmente para liberar os proximos estados.</span>
    </div>
  `;
}

function renderReview() {
  const character = selectedCharacter();
  if (!character) {
    setTitle("Revisao", "Sem personagens cadastrados");
    app.innerHTML = `<div class="empty">Crie ou importe um personagem antes de revisar assets.</div>`;
    return;
  }
  const assets = assetsFor(character.id, state.reviewState);
  const messages = messagesFor(character.id, state.reviewState);
  const jobs = jobsFor(character.id, state.reviewState);
  const targetAsset = selectedCorrectionAsset(assets);
  const currentState = stateRecord(character, state.reviewState);
  const spec = stateSpecs[state.reviewState];
  const blockedReason = stateBlockReason(character, state.reviewState);
  const nextStep = nextWorkflowStep(character);
  const pendingHere = isPendingGeneration(character.id, state.reviewState);
  setTitle("Revisao", `${character.displayName} - ${state.reviewState}`);
  app.innerHTML = `
    ${supabaseNotice()}
    ${pendingHere ? renderGenerationNotice(state.pendingGeneration) : ""}
    <div class="review-layout">
      <section class="panel">
        <div class="panel-head">
          <h2>Assets</h2>
          <div class="inline-controls">
            <span class="pill ${badgeClass(currentState.status)}">${escapeHtml(currentState.status)}</span>
            <span class="pill">${spec.frames} frames / ${spec.fps} FPS</span>
            <select id="reviewStateSelect">
              ${stateOrder.map((item) => `<option value="${item}" ${item === state.reviewState ? "selected" : ""}>${item}</option>`).join("")}
            </select>
            <button class="small-button primary" data-generate-state="${escapeHtml(state.reviewState)}" ${disabledAttr(blockedReason || state.busy)}>${spinnerLabel(pendingHere, `Gerar ${state.reviewState}`, "Gerando...")}</button>
            <button class="small-button" data-continue-character="${escapeHtml(character.id)}" ${disabledAttr(nextStep.action === "blocked" || state.busy)}>${spinnerLabel(operationMatches("continue_character", character.id), "Proximo passo", "Carregando...")}</button>
          </div>
        </div>
        ${character.entityType === "hero"
          ? `<div class="notice action-notice"><strong>Modo heroi</strong><span>Referencias de outros personagens serao usadas somente para estilo, paleta, contorno e leitura pixel art. A identidade do heroi vem do catalogo.</span></div>`
          : ""}
        ${blockedReason ? `<div class="notice action-notice">${escapeHtml(blockedReason)}</div>` : ""}
        ${renderValidationNotice(currentState, jobs)}
        <div class="panel-body asset-grid">
          ${assets.map(renderAssetCard).join("") || `<div class="empty">Sem assets para este estado.</div>`}
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Chat de correcao</h2><span class="pill ${state.data.api.imageGenerationEnabled ? "ok" : "pending"}">${state.data.api.imageGenerationEnabled ? "gera imagem" : "registra job"}</span></div>
        <div id="chatLog" class="chat-log">
          ${messages.map((message) => `
            <div class="message ${message.role === "user" ? "user" : "assistant"}">${escapeHtml(message.content)}</div>
          `).join("") || `<div class="empty">Sem mensagens.</div>`}
        </div>
        ${renderStateJobs(jobs)}
        <form id="generationForm" class="panel-body chat-controls">
          <div class="inline-controls">
            <select name="sourceAssetId">
              <option value="" ${targetAsset ? "" : "selected"}>Sem asset alvo</option>
              ${assets.map((asset) => `
                <option value="${escapeHtml(asset.id)}" ${targetAsset?.id === asset.id ? "selected" : ""}>
                  ${escapeHtml(`#${asset.id} ${asset.status} - ${(asset.path || asset.storagePath || "asset").split("/").at(-1)}`)}
                </option>
              `).join("")}
            </select>
            <label class="toggle"><input type="checkbox" name="useReferences" checked> referencias ativas</label>
          </div>
          ${targetAsset ? `<div class="target-note">Asset alvo: #${escapeHtml(targetAsset.id)} ${escapeHtml(targetAsset.state)}. A nova geracao sera uma versao corrigida dele.</div>` : ""}
          ${state.data.api.imageGenerationEnabled ? "" : `<div class="notice">OPENAI_API_KEY nao esta configurada. O chat vai salvar o job e o prompt no banco local.</div>`}
          <textarea name="instruction" required placeholder="Ex.: refazer apenas o frame 4 do death; manter o capuz e corrigir a mao da adaga"></textarea>
          <div class="inline-controls">
            <button class="button" type="submit" ${disabledAttr(state.busy)}>${spinnerLabel(pendingHere, "Enviar correcao", "Gerando...")}</button>
            <button class="button secondary" type="button" data-sync-catalog ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("sync_catalog"), "Sincronizar JSON", "Sincronizando...")}</button>
          </div>
        </form>
      </section>
    </div>
  `;
  const chatLog = document.querySelector("#chatLog");
  if (chatLog) chatLog.scrollTop = chatLog.scrollHeight;
}

function renderAssetCard(asset) {
  const previewUrl = asset.animatedPreviewUrl || asset.contactSheetUrl || asset.url || imageUrl(asset, asset.animatedPreview || asset.contactSheet || asset.path);
  return `
    <article class="asset-card">
      <a class="asset-thumb checker" href="${previewUrl}" target="_blank">
        <img src="${previewUrl}" alt="${escapeHtml(asset.path || asset.storagePath)}">
      </a>
      <div class="asset-info">
        <h3>#${asset.id} ${escapeHtml(asset.state)}</h3>
        <span class="pill ${badgeClass(asset.status)}">${escapeHtml(asset.status)}</span>
        <span class="pill">${asset.frameCount || "-"} / ${stateSpecs[asset.state]?.frames || "-"} frames</span>
        <div class="path">${escapeHtml(asset.storagePath || asset.path)}</div>
        <div class="asset-actions">
          <button class="small-button primary" data-correct-asset="${escapeHtml(asset.id)}">Corrigir</button>
          <button class="small-button" data-validate-asset="${asset.id}" ${disabledAttr(state.busy)} title="Checa tamanho, alpha, fundo, margens, escala aparente, contagem de frames e gera relatorio tecnico.">${spinnerLabel(operationMatches("validate_asset", asset.id), "Validar", "Validando...")}</button>
          ${(asset.animatedPreview || asset.path || asset.storagePath)
            ? `<a class="small-button" href="/api/assets/${encodeURIComponent(asset.id)}/preview-slow.gif?fps=2" target="_blank" rel="noopener" title="Abre este GIF em 2 FPS para inspecionar cada frame com mais calma.">Ver lento (2 FPS)</a>`
            : ""}
          ${asset.status === "validation_failed"
            ? `<button class="small-button warn" data-accept-asset="${asset.id}" ${disabledAttr(state.busy)} title="Aceita manualmente o asset e libera a continuidade, mantendo a falha no relatorio.">${spinnerLabel(operationMatches("accept_asset", asset.id), "Aceitar e continuar", "Aceitando...")}</button>`
            : ""}
          ${asset.status === "technical_pass_pending_visual_approval"
            ? `<button class="small-button primary" data-approve-asset="${asset.id}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_asset", asset.id), "Aprovar", "Aprovando...")}</button>`
            : ""}
          ${asset.validationReport ? `<a class="small-button" href="${asset.validationReportUrl || mediaUrl(asset.validationReport)}" target="_blank">Relatorio</a>` : ""}
        </div>
      </div>
    </article>
  `;
}

function renderItemIcons() {
  const allItems = itemIcons();
  const pendingItems = allItems.filter((item) => !item.path && !item.storagePath);
  const filters = state.iconFilters;
  const values = (field) => [...new Set(allItems.map((item) => item[field]).filter(Boolean))].sort();
  const filtered = allItems.filter((item) => {
    const search = filters.query.toLowerCase();
    const text = `${item.itemKey} ${item.name} ${item.visualPrompt}`.toLowerCase();
    return (!search || text.includes(search))
      && (!filters.itemClass || item.itemClass === filters.itemClass)
      && (!filters.family || item.family === filters.family)
      && (!filters.slot || item.slot === filters.slot);
  });
  const selected = selectedItemIcon();
  const selectedJobs = selected ? itemIconJobs(selected.itemKey) : [];
  const selectedError = readableJobError(selectedJobs.find((job) => job.error)?.error);
  const approved = allItems.filter((item) => item.status === "approved").length;
  const generated = allItems.filter((item) => item.path || item.storagePath).length;
  const schemaMissing = state.data.itemIconsStatus === "schema_missing";
  setTitle("Icones", "Catalogo de itens RPG, geracao e revisao visual");
  app.innerHTML = `
    ${schemaMissing ? `<div class="notice" style="margin-bottom:14px">As tabelas de icones ainda nao existem no Supabase. Execute <span class="path">supabase/item_icons_schema.sql</span> no SQL Editor e atualize esta tela.</div>` : ""}
    <div class="grid three">
      <div class="metric"><span>Itens no catalogo</span><strong>${allItems.length}</strong></div>
      <div class="metric"><span>Icones gerados</span><strong>${generated}</strong></div>
      <div class="metric"><span>Icones aprovados</span><strong>${approved}</strong></div>
    </div>
    <section class="panel" style="margin-top:14px">
      <div class="panel-head">
        <h2>Catalogo de icones</h2>
        <div class="inline-controls">
          <a class="small-button" href="/api/item-icons/template.csv" download="modelo-item-icons-dream-path.csv">Modelo CSV</a>
          <button class="small-button" data-import-item-icons ${disabledAttr(state.busy || schemaMissing)}>Importar CSV</button>
          <button class="small-button primary" data-export-item-icons ${disabledAttr(state.busy || schemaMissing)}>${spinnerLabel(operationMatches("export_item_icons"), "Exportar todos", "Preparando...")}</button>
          <button class="small-button primary" data-generate-all-item-icons ${disabledAttr(state.busy || schemaMissing || !pendingItems.length)}>${spinnerLabel(operationMatches("generate_all_item_icons"), pendingItems.length ? `Gerar todos (${pendingItems.length})` : "Todos gerados", "Gerando...")}</button>
          <button class="small-button" data-refresh ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("refresh"), "Atualizar", "Atualizando...")}</button>
        </div>
      </div>
      <input id="itemIconCsvInput" type="file" accept=".csv,text/csv" hidden>
      <div class="panel-body filter-bar">
        <input data-icon-filter="query" value="${escapeHtml(filters.query)}" placeholder="Buscar por nome, chave ou descricao">
        <select data-icon-filter="itemClass"><option value="">Todas as classes</option>${values("itemClass").map((value) => `<option value="${escapeHtml(value)}" ${filters.itemClass === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
        <select data-icon-filter="family"><option value="">Todas as familias</option>${values("family").map((value) => `<option value="${escapeHtml(value)}" ${filters.family === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
        <select data-icon-filter="slot"><option value="">Todos os slots</option>${values("slot").map((value) => `<option value="${escapeHtml(value)}" ${filters.slot === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
      </div>
      <div class="panel-body icon-grid">
        ${filtered.map(renderItemIconCard).join("") || `<div class="empty">Nenhum item encontrado. Importe o CSV do catalogo para comecar.</div>`}
      </div>
    </section>
    <div class="grid two" style="margin-top:14px">
      <section class="panel">
        <div class="panel-head"><h2>${selected ? "Gerar ou corrigir" : "Selecione um item"}</h2><span class="pill">PNG 512x512</span></div>
        ${selected ? `
          <form id="itemIconGenerationForm" class="panel-body chat-controls" data-item-key="${escapeHtml(selected.itemKey)}">
            <div class="icon-editor-preview checker">${itemIconUrl(selected) ? `<img src="${itemIconUrl(selected)}" alt="${escapeHtml(selected.name)}">` : `<span class="missing-thumb">sem icone gerado</span>`}</div>
            <div class="target-note"><strong>${escapeHtml(selected.name)}</strong> <span class="path">${escapeHtml(selected.itemKey)}</span><br>${escapeHtml(selected.visualPrompt || "Sem descricao visual no CSV.")}</div>
            <div class="inline-controls">
              <span class="pill ${badgeClass(selected.status)}">${escapeHtml(selected.status)}</span>
              <span class="pill">versao ${selected.version}</span>
              <label class="toggle"><input type="checkbox" name="useReferences" checked> referencias de estilo</label>
            </div>
            ${selectedError ? `<div class="error-notice">${escapeHtml(selectedError)}</div>` : ""}
            <textarea name="instruction" placeholder="Ex.: manter a forma e corrigir a empunhadura; trocar apenas o material para ferro gasto."></textarea>
            <div class="inline-controls">
              <button class="button" type="submit" ${disabledAttr(state.busy || schemaMissing)}>${spinnerLabel(operationMatches("generate_item_icon", selected.itemKey), selected.path || selected.storagePath ? "Enviar correcao" : "Gerar icone", "Gerando...")}</button>
              ${selected.path || selected.storagePath ? `<button class="button secondary" type="button" data-validate-item-icon="${escapeHtml(selected.itemKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("validate_item_icon", selected.itemKey), "Validar", "Validando...")}</button>` : ""}
              ${selected.status === "validation_failed" ? `<button class="small-button warn" type="button" data-accept-item-icon="${escapeHtml(selected.itemKey)}" ${disabledAttr(state.busy)}>Aceitar e continuar</button>` : ""}
              ${selected.status === "technical_pass_pending_visual_approval" ? `<button class="small-button primary" type="button" data-approve-item-icon="${escapeHtml(selected.itemKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_item_icon", selected.itemKey), "Aprovar", "Aprovando...")}</button>` : ""}
            </div>
          </form>
          <div class="job-list">${selectedJobs.slice(0, 6).map(renderItemIconJob).join("") || `<div class="muted">Nenhuma tentativa registrada.</div>`}</div>
        ` : `<div class="panel-body empty">Importe itens e selecione um card para gerar o primeiro icone.</div>`}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Regras de geracao</h2><span class="pill ok">aplicadas automaticamente</span></div>
        <div class="panel-body rule-list">
          <p>Objeto unico, isolado e centralizado em canvas transparente 512x512.</p>
          <p>Margem minima de ${ITEM_ICON_MIN_MARGIN_SAFE()} px, sem cortes, texto, personagem ou sombra de chao.</p>
          <p>O prompt visual do CSV orienta o design; referencias anexadas servem somente para estilo, paleta e leitura pixel art.</p>
          <p>Uma cor nova so e aplicada quando a cor for pedida na instrucao. Caso contrario, a cor da versao anterior e preservada.</p>
        </div>
      </section>
    </div>
  `;
}

function ITEM_ICON_MIN_MARGIN_SAFE() {
  return 48;
}

function renderItemIconCard(item) {
  const preview = itemIconUrl(item);
  const busy = operationMatches("generate_item_icon", item.itemKey);
  return `
    <article class="icon-card ${state.selectedItemKey === item.itemKey ? "selected" : ""}" data-select-item-icon="${escapeHtml(item.itemKey)}">
      <button class="icon-card-select" type="button" data-select-item-icon="${escapeHtml(item.itemKey)}" aria-label="Selecionar ${escapeHtml(item.name)}">
        <div class="icon-thumb checker">${preview ? `<img src="${preview}" alt="${escapeHtml(item.name)}">` : `<span class="missing-thumb">sem icone</span>`}</div>
      </button>
      <div class="icon-info">
        <div class="icon-title"><h3>${escapeHtml(item.name)}</h3><span class="pill ${badgeClass(item.status)}">${escapeHtml(item.status)}</span></div>
        <div class="path">${escapeHtml(item.itemKey)}</div>
        <div class="icon-meta"><span class="pill">${escapeHtml(item.itemClass || "shared")}</span><span class="pill">${escapeHtml(item.family || "-")}</span><span class="pill">${escapeHtml(item.slot || "-")}</span></div>
        <div class="icon-actions">
          <button class="small-button primary" type="button" data-generate-item-icon="${escapeHtml(item.itemKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(busy, item.path || item.storagePath ? "Corrigir" : "Gerar", "Gerando...")}</button>
          ${item.path || item.storagePath ? `<button class="small-button" type="button" data-validate-item-icon="${escapeHtml(item.itemKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("validate_item_icon", item.itemKey), "Validar", "Validando...")}</button>` : ""}
          ${item.status === "technical_pass_pending_visual_approval" ? `<button class="small-button primary" type="button" data-approve-item-icon="${escapeHtml(item.itemKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_item_icon", item.itemKey), "Aprovar", "Aprovando...")}</button>` : ""}
        </div>
      </div>
    </article>
  `;
}

function renderItemIconJob(job) {
  const error = readableJobError(job.error);
  return `
    <div class="job-row">
      <span>#${escapeHtml(job.id)}</span>
      <span class="pill ${badgeClass(job.status)}">${escapeHtml(job.status)}</span>
      <span>${escapeHtml(job.instruction || "Geracao inicial")}</span>
      ${job.outputPath ? `<span class="path">${escapeHtml(job.outputPath)}</span>` : ""}
      ${error ? `<span class="job-error">${escapeHtml(error)}</span>` : ""}
    </div>
  `;
}

function renderSkillVfx() {
  const allSkills = skillVfxItems();
  const pendingSkills = allSkills.filter((skill) => !skill.path && !skill.storagePath);
  const filters = state.skillVfxFilters;
  const values = (field) => [...new Set(allSkills.map((skill) => skill[field]).filter(Boolean))].sort();
  const filtered = allSkills.filter((skill) => {
    const search = filters.query.toLowerCase();
    const text = `${skill.skillKey} ${skill.name} ${skill.visualPrompt} ${skill.element} ${skill.target}`.toLowerCase();
    return (!search || text.includes(search))
      && (!filters.skillClass || skill.skillClass === filters.skillClass)
      && (!filters.family || skill.family === filters.family)
      && (!filters.vfxType || skill.vfxType === filters.vfxType)
      && (!filters.element || skill.element === filters.element);
  });
  const selected = selectedSkillVfx();
  const selectedJobs = selected ? skillVfxJobs(selected.skillKey) : [];
  const selectedError = readableJobError(selectedJobs.find((job) => job.error)?.error);
  const generated = allSkills.filter((skill) => skill.path || skill.storagePath).length;
  const approved = allSkills.filter((skill) => skill.status === "approved").length;
  const schemaMissing = state.data.skillVfxStatus === "schema_missing";
  setTitle("VFX Skills", "Sprites de efeitos visuais para as skills, no mesmo pipeline pixel art dos personagens");
  app.innerHTML = `
    ${schemaMissing ? `<div class="notice" style="margin-bottom:14px">As tabelas de VFX ainda nao existem no Supabase. Execute <span class="path">supabase/skill_vfx_schema.sql</span> no SQL Editor e atualize esta tela.</div>` : ""}
    <div class="grid three">
      <div class="metric"><span>Skills no catalogo</span><strong>${allSkills.length}</strong></div>
      <div class="metric"><span>Sprites geradas</span><strong>${generated}</strong></div>
      <div class="metric"><span>Sprites aprovadas</span><strong>${approved}</strong></div>
    </div>
    <section class="panel" style="margin-top:14px">
      <div class="panel-head">
        <h2>Catalogo de VFX</h2>
        <div class="inline-controls">
          <a class="small-button" href="/api/skill-vfx/template.csv" download="modelo-skill-vfx-dream-path.csv">Modelo CSV</a>
          <button class="small-button" data-import-skill-vfx ${disabledAttr(state.busy || schemaMissing)}>Importar CSV</button>
          <button class="small-button primary" data-export-skill-vfx ${disabledAttr(state.busy || schemaMissing)}>${spinnerLabel(operationMatches("export_skill_vfx"), "Exportar sprites", "Preparando...")}</button>
          <button class="small-button primary" data-generate-all-skill-vfx ${disabledAttr(state.busy || schemaMissing || !pendingSkills.length)}>${spinnerLabel(operationMatches("generate_all_skill_vfx"), pendingSkills.length ? `Gerar todos (${pendingSkills.length})` : "Todos gerados", "Gerando...")}</button>
          <button class="small-button" data-refresh ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("refresh"), "Atualizar", "Atualizando...")}</button>
        </div>
      </div>
      <input id="skillVfxCsvInput" type="file" accept=".csv,text/csv" hidden>
      <div class="panel-body filter-bar skill-filter-bar">
        <input data-skill-vfx-filter="query" value="${escapeHtml(filters.query)}" placeholder="Buscar skill, elemento ou descricao">
        <select data-skill-vfx-filter="skillClass"><option value="">Todas as classes</option>${values("skillClass").map((value) => `<option value="${escapeHtml(value)}" ${filters.skillClass === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
        <select data-skill-vfx-filter="family"><option value="">Todas as familias</option>${values("family").map((value) => `<option value="${escapeHtml(value)}" ${filters.family === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
        <select data-skill-vfx-filter="vfxType"><option value="">Todos os tipos</option>${values("vfxType").map((value) => `<option value="${escapeHtml(value)}" ${filters.vfxType === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
        <select data-skill-vfx-filter="element"><option value="">Todos os elementos</option>${values("element").map((value) => `<option value="${escapeHtml(value)}" ${filters.element === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("")}</select>
      </div>
      <div class="panel-body icon-grid skill-vfx-grid">
        ${filtered.map(renderSkillVfxCard).join("") || `<div class="empty">Nenhuma skill encontrada. Importe o CSV de VFX para comecar.</div>`}
      </div>
    </section>
    <div class="grid two" style="margin-top:14px">
      <section class="panel">
        <div class="panel-head"><h2>${selected ? "Gerar ou corrigir" : "Selecione uma skill"}</h2><span class="pill">sheet ${selected ? escapeHtml(selected.frameSize) : "256x256"}</span></div>
        ${selected ? `
          <form id="skillVfxGenerationForm" class="panel-body chat-controls" data-skill-key="${escapeHtml(selected.skillKey)}">
            <div class="skill-vfx-editor-preview checker">${skillVfxPreviewUrl(selected) ? `<img src="${skillVfxPreviewUrl(selected)}" alt="${escapeHtml(selected.name)}">` : `<span class="missing-thumb">sem sprite gerada</span>`}</div>
            <div class="target-note"><strong>${escapeHtml(selected.name)}</strong> <span class="path">${escapeHtml(selected.skillKey)}</span><br>${escapeHtml(selected.visualPrompt || "Sem descricao visual no CSV.")}</div>
            <div class="inline-controls">
              <span class="pill ${badgeClass(selected.status)}">${escapeHtml(selected.status)}</span>
              <span class="pill">${selected.frameCount} frames / ${selected.fps} FPS</span>
              <span class="pill">${escapeHtml(selected.grid)}</span>
              <label class="toggle"><input type="checkbox" name="useReferences" checked> referencias de estilo</label>
            </div>
            ${selectedError ? `<div class="error-notice">${escapeHtml(selectedError)}</div>` : ""}
            <textarea name="instruction" placeholder="Ex.: manter o nucleo de fogo; deixar o impacto maior no frame 4 e reduzir o rastro no frame final."></textarea>
            <div class="inline-controls">
              <button class="button" type="submit" ${disabledAttr(state.busy || schemaMissing)}>${spinnerLabel(operationMatches("generate_skill_vfx", selected.skillKey), selected.path || selected.storagePath ? "Enviar correcao" : "Gerar VFX", "Gerando...")}</button>
              ${selected.path || selected.storagePath ? `<button class="button secondary" type="button" data-validate-skill-vfx="${escapeHtml(selected.skillKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("validate_skill_vfx", selected.skillKey), "Validar", "Validando...")}</button>` : ""}
              ${selected.status === "validation_failed" ? `<button class="small-button warn" type="button" data-accept-skill-vfx="${escapeHtml(selected.skillKey)}" ${disabledAttr(state.busy)}>Aceitar e continuar</button>` : ""}
              ${selected.status === "technical_pass_pending_visual_approval" ? `<button class="small-button primary" type="button" data-approve-skill-vfx="${escapeHtml(selected.skillKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_skill_vfx", selected.skillKey), "Aprovar", "Aprovando...")}</button>` : ""}
            </div>
          </form>
          <div class="job-list">${selectedJobs.slice(0, 6).map(renderSkillVfxJob).join("") || `<div class="muted">Nenhuma tentativa registrada.</div>`}</div>
        ` : `<div class="panel-body empty">Importe skills e selecione um card para gerar o primeiro VFX.</div>`}
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Regras de producao</h2><span class="pill ok">aplicadas automaticamente</span></div>
        <div class="panel-body rule-list">
          <p>Uma animacao por skill, em sprite sheet transparente, com ${selected ? selected.frameCount : 6} frames e grade definida no CSV.</p>
          <p>Cada efeito fica completamente dentro da propria celula, sem atravessar bordas, linhas de grade ou tocar outra celula.</p>
          <p>A arte usa pixel art, contorno e disciplina de paleta compativeis com as referencias de personagens; nao inclui personagem, UI, texto ou chao.</p>
          <p>O ZIP inclui a sheet master 256x256, frames individuais, sheet runtime 128x128, preview GIF, CSV, JSON e relatorios.</p>
        </div>
      </section>
    </div>
  `;
}

function skillVfxPreviewUrl(skill) {
  if (skill?.animatedPreviewUrl) return skill.animatedPreviewUrl;
  if (skill?.animatedPreview) return mediaUrl(skill.animatedPreview);
  return skillVfxUrl(skill);
}

function renderSkillVfxCard(skill) {
  const preview = skillVfxPreviewUrl(skill);
  const busy = operationMatches("generate_skill_vfx", skill.skillKey);
  return `
    <article class="icon-card skill-vfx-card ${state.selectedSkillKey === skill.skillKey ? "selected" : ""}">
      <button class="icon-card-select" type="button" data-select-skill-vfx="${escapeHtml(skill.skillKey)}" aria-label="Selecionar ${escapeHtml(skill.name)}">
        <div class="skill-vfx-thumb checker">${preview ? `<img src="${preview}" alt="${escapeHtml(skill.name)}">` : `<span class="missing-thumb">sem sprite</span>`}</div>
      </button>
      <div class="icon-info">
        <div class="icon-title"><h3>${escapeHtml(skill.name)}</h3><span class="pill ${badgeClass(skill.status)}">${escapeHtml(skill.status)}</span></div>
        <div class="path">${escapeHtml(skill.skillKey)}</div>
        <div class="icon-meta"><span class="pill">${escapeHtml(skill.skillClass || "shared")}</span><span class="pill">${escapeHtml(skill.element || "-")}</span><span class="pill">${escapeHtml(skill.vfxType || "-")}</span><span class="pill">${skill.frameCount}f / ${skill.fps}fps</span></div>
        <div class="icon-actions">
          <button class="small-button primary" type="button" data-generate-skill-vfx="${escapeHtml(skill.skillKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(busy, skill.path || skill.storagePath ? "Corrigir" : "Gerar", "Gerando...")}</button>
          ${skill.path || skill.storagePath ? `<button class="small-button" type="button" data-validate-skill-vfx="${escapeHtml(skill.skillKey)}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("validate_skill_vfx", skill.skillKey), "Validar", "Validando...")}</button>` : ""}
        </div>
      </div>
    </article>
  `;
}

function renderSkillVfxJob(job) {
  const error = readableJobError(job.error);
  return `
    <div class="job-row">
      <span>#${escapeHtml(job.id)}</span>
      <span class="pill ${badgeClass(job.status)}">${escapeHtml(job.status)}</span>
      <span>${escapeHtml(job.instruction || "Geracao inicial")}</span>
      ${job.outputPath ? `<span class="path">${escapeHtml(job.outputPath)}</span>` : ""}
      ${error ? `<span class="job-error">${escapeHtml(error)}</span>` : ""}
    </div>
  `;
}

async function generateItemIcon(itemKey, instruction = "", useReferences = true) {
  const item = itemIcons().find((entry) => entry.itemKey === itemKey);
  if (!item) throw new Error("Item icon nao encontrado.");
  state.selectedItemKey = itemKey;
  state.view = "icons";
  await runOperation(
    {
      type: "generate_item_icon",
      id: itemKey,
      label: item.path || item.storagePath ? `Corrigindo ${item.name}` : `Gerando ${item.name}`,
      detail: "Gerando PNG transparente 512x512 e executando a validacao tecnica.",
    },
    () => api("/api/item-icons/generate", {
      method: "POST",
      body: JSON.stringify({
        itemKey,
        sourceItemKey: item.path || item.storagePath ? item.itemKey : "",
        instruction,
        referenceIds: useReferences ? activeReferenceIds("") : [],
      }),
    }),
  );
}

async function generateAllItemIcons() {
  const pendingItems = itemIcons().filter((item) => !item.path && !item.storagePath);
  if (!pendingItems.length) {
    alert("Todos os itens ja possuem um icone gerado.");
    return;
  }
  if (!window.confirm(`Gerar ${pendingItems.length} icones sem arquivo? Cada item fara uma chamada para a API de imagens.`)) return;

  const results = await runOperation(
    {
      type: "generate_all_item_icons",
      label: `Gerando 0/${pendingItems.length} icones`,
      detail: "Processando os itens em sequencia e executando a validacao tecnica de cada PNG.",
    },
    async () => {
      const results = [];
      for (const [index, item] of pendingItems.entries()) {
        state.operation.label = `Gerando ${index + 1}/${pendingItems.length}: ${item.name}`;
        state.operation.detail = "A chamada atual pode levar alguns minutos.";
        renderShell();
        render();
        try {
          const job = await api("/api/item-icons/generate", {
            method: "POST",
            body: JSON.stringify({
              itemKey: item.itemKey,
              sourceItemKey: "",
              instruction: "",
              referenceIds: activeReferenceIds(""),
            }),
          });
          results.push({ item, job });
          if (isBatchBlockingError(job?.error)) break;
        } catch (error) {
          results.push({ item, error: error.message });
          if (isBatchBlockingError(error.message)) break;
        }
      }
      return results;
    },
  );

  const failed = results.filter(({ job, error }) => error || job?.status === "failed" || job?.status === "awaiting_api_key");
  const stoppedEarly = results.length < pendingItems.length;
  alert(
    `Lote concluido. Processados: ${results.length}. Falhas: ${failed.length}.${stoppedEarly ? " O lote foi interrompido por um erro de creditos ou configuracao." : ""}`,
  );
}

async function generateSkillVfx(skillKey, instruction = "", useReferences = true) {
  const skill = skillVfxItems().find((entry) => entry.skillKey === skillKey);
  if (!skill) throw new Error("Skill VFX nao encontrada.");
  state.selectedSkillKey = skillKey;
  state.view = "skill-vfx";
  await runOperation(
    {
      type: "generate_skill_vfx",
      id: skillKey,
      label: skill.path || skill.storagePath ? `Corrigindo ${skill.name}` : `Gerando ${skill.name}`,
      detail: "Gerando sprite sheet transparente e executando a validacao tecnica dos frames.",
    },
    () => api("/api/skill-vfx/generate", {
      method: "POST",
      body: JSON.stringify({
        skillKey,
        sourceSkillKey: skill.path || skill.storagePath ? skill.skillKey : "",
        instruction,
        referenceIds: useReferences ? activeReferenceIds("") : [],
      }),
    }),
  );
}

async function generateAllSkillVfx() {
  const pendingSkills = skillVfxItems().filter((skill) => !skill.path && !skill.storagePath);
  if (!pendingSkills.length) {
    alert("Todas as skills ja possuem uma sprite gerada.");
    return;
  }
  if (!window.confirm(`Gerar ${pendingSkills.length} VFX? Cada skill fara uma chamada para a API de imagens.`)) return;

  const results = await runOperation(
    {
      type: "generate_all_skill_vfx",
      label: `Gerando 0/${pendingSkills.length} VFX`,
      detail: "Processando as skills em sequencia e validando cada sprite sheet.",
    },
    async () => {
      const results = [];
      for (const [index, skill] of pendingSkills.entries()) {
        state.operation.label = `Gerando ${index + 1}/${pendingSkills.length}: ${skill.name}`;
        state.operation.detail = "A chamada atual pode levar alguns minutos.";
        renderShell();
        render();
        try {
          const job = await api("/api/skill-vfx/generate", {
            method: "POST",
            body: JSON.stringify({
              skillKey: skill.skillKey,
              sourceSkillKey: "",
              instruction: "",
              referenceIds: activeReferenceIds(""),
            }),
          });
          results.push({ skill, job });
          if (isBatchBlockingError(job?.error)) break;
        } catch (error) {
          results.push({ skill, error: error.message });
          if (isBatchBlockingError(error.message)) break;
        }
      }
      return results;
    },
  );
  const failed = results.filter(({ job, error }) => error || job?.status === "failed" || job?.status === "awaiting_api_key");
  const stoppedEarly = results.length < pendingSkills.length;
  alert(`Lote concluido. Processados: ${results.length}. Falhas: ${failed.length}.${stoppedEarly ? " O lote foi interrompido por um erro de creditos ou configuracao." : ""}`);
}

function renderReferences() {
  setTitle("Referencias", "Imagens de identidade, estilo, paleta, proporcao e animacao");
  app.innerHTML = `
    <div class="grid two">
      <section class="panel">
        <div class="panel-head"><h2>Galeria</h2><button class="small-button" data-refresh ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("refresh"), "Revarrer", "Atualizando...")}</button></div>
        <div class="panel-body reference-grid">
          ${state.data.references.map(renderReferenceCard).join("") || `<div class="empty">Sem referencias.</div>`}
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Adicionar referencia</h2></div>
        <form id="newReferenceForm" class="panel-body form-grid">
          <div class="field wide"><label>Titulo</label><input name="title" required></div>
          <div class="field wide"><label>Caminho local</label><input name="path" placeholder="art-pipeline/references/style-library/exemplo.png"></div>
          <div class="field"><label>Tipo</label><select name="kind">
            <option>style reference</option>
            <option>identity reference</option>
            <option>palette reference</option>
            <option>proportion reference</option>
            <option>animation reference</option>
            <option>framing reference</option>
            <option>negative reference</option>
          </select></div>
          <div class="field"><label>Prioridade</label><select name="priority"><option>auxiliary</option><option>identity</option><option>negative</option></select></div>
          <div class="field wide"><label>Personagem</label><select name="characterId">
            <option value="">Global</option>
            ${state.data.characters.map((character) => `<option value="${escapeHtml(character.id)}">${escapeHtml(character.displayName)}</option>`).join("")}
          </select></div>
          <div class="field wide"><label>Notas</label><textarea name="notes"></textarea></div>
          <div class="wide"><button class="button" type="submit" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("create_reference"), "Adicionar", "Adicionando...")}</button></div>
        </form>
      </section>
    </div>
  `;
}

function renderReferenceCard(reference) {
  return `
    <article class="reference-card">
      <div class="reference-thumb checker">
        ${reference.url || reference.path ? `<img src="${reference.url || mediaUrl(reference.path)}" alt="${escapeHtml(reference.title)}">` : `<span class="missing-thumb">sem arquivo local</span>`}
      </div>
      <div class="reference-info">
        <h3>${escapeHtml(reference.title)}</h3>
        <div class="inline-controls">
          <span class="pill ${reference.active ? "ok" : "pending"}">${reference.active ? "ativa" : "inativa"}</span>
          <span class="pill">${escapeHtml(reference.priority)}</span>
        </div>
        <div class="path">${escapeHtml(reference.storagePath || reference.path || "referencia da conversa")}</div>
        <div class="path">${escapeHtml(reference.classification.join(", "))}</div>
        <div class="reference-actions">
          <button class="small-button" data-toggle-reference="${reference.id}" data-active="${reference.active ? "0" : "1"}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("toggle_reference", reference.id), reference.active ? "Desativar" : "Ativar", "Salvando...")}</button>
        </div>
      </div>
    </article>
  `;
}

function renderJobs() {
  setTitle("Jobs", "Historico de geracao, prompts e validacao");
  app.innerHTML = `
    <section class="panel">
      <div class="panel-head"><h2>Execucoes</h2><span class="pill">${state.data.jobs.length}</span></div>
      <div class="panel-body table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Personagem</th><th>Estado</th><th>Status</th><th>Instrucao</th><th>Saida</th><th>Erro</th></tr></thead>
          <tbody>
            ${state.data.jobs.map((job) => `
              <tr>
                <td>#${job.id}</td>
                <td>${escapeHtml(job.characterId)}</td>
                <td>${escapeHtml(job.state)}</td>
                <td><span class="pill ${badgeClass(job.status)}">${escapeHtml(job.status)}</span></td>
                <td>${escapeHtml(job.instruction)}</td>
                <td class="path">${escapeHtml(job.outputPath || "-")}</td>
                <td class="path">${escapeHtml(job.error || "-")}</td>
              </tr>
            `).join("") || `<tr><td colspan="7">Sem jobs.</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

async function generateState(character, stateName, instruction = null) {
  const blockedReason = stateBlockReason(character, stateName);
  if (blockedReason) throw new Error(blockedReason);
  state.selectedCharacterId = character.id;
  state.reviewState = stateName;
  state.view = "review";
  // A new concept must come from the catalog and style references, not inherit an old visual version.
  const sourceAsset = stateName === "concept" ? null : latestAssetForState(character.id, stateName);
  await runGenerationRequest({
    character,
    stateName,
    sourceAssetId: sourceAsset?.id || "",
    referenceIds: activeReferenceIds(character.id),
    instruction: instruction || defaultGenerationInstruction(character, stateName),
    label: `Gerando ${stateName} de ${character.displayName}`,
  });
}

async function runGenerationRequest({ character, stateName, sourceAssetId, referenceIds, instruction, label }) {
  state.busy = true;
  state.pendingGeneration = {
    characterId: character.id,
    stateName,
    sourceAssetId: sourceAssetId || null,
    label,
  };
  state.selectedCharacterId = character.id;
  state.reviewState = stateName;
  state.view = "review";
  renderShell();
  render();

  let refreshTimer = null;
  const refresh = async () => {
    try {
      state.data = await api("/api/bootstrap");
      renderShell();
      render();
    } catch {
      // The main request below will surface the actionable error.
    }
  };

  try {
    refreshTimer = window.setInterval(refresh, 8000);
    await api("/api/generation", {
      method: "POST",
      body: JSON.stringify({
        characterId: character.id,
        state: stateName,
        sourceAssetId,
        referenceIds,
        instruction,
      }),
    });
  } finally {
    if (refreshTimer) window.clearInterval(refreshTimer);
    state.busy = false;
    state.pendingGeneration = null;
    await load();
    state.view = "review";
    render();
  }
}

async function runOperation(operation, task, { reload = true } = {}) {
  state.busy = true;
  state.operation = operation;
  renderShell();
  render();
  try {
    return await task();
  } finally {
    state.busy = false;
    state.operation = null;
    if (reload) {
      await load();
    } else {
      renderShell();
      render();
    }
  }
}

async function continueCharacter(characterId) {
  const character = state.data.characters.find((item) => item.id === characterId);
  if (!character) throw new Error("Personagem nao encontrado.");
  state.selectedCharacterId = character.id;
  const step = nextWorkflowStep(character);
  if (step.action === "generate") {
    state.operation = null;
    await generateState(character, step.stateName);
    return;
  }
  if (step.action === "review") {
    state.reviewState = step.stateName;
    state.view = "review";
    renderShell();
    render();
    return;
  }
  if (step.action === "done") {
    state.view = "references";
    renderShell();
    render();
    return;
  }
  throw new Error(step.label);
}

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button, a");
  if (!target) return;
  try {
    if (target.matches(".nav-button")) {
      state.view = target.dataset.view;
      render();
    }
    if (target.dataset.go) {
      state.view = target.dataset.go;
      render();
    }
    if (target.dataset.selectCharacter) {
      state.selectedCharacterId = target.dataset.selectCharacter;
      state.editingCharacterId = null;
      renderShell();
      render();
    }
    if (target.dataset.editCharacter) {
      state.selectedCharacterId = target.dataset.editCharacter;
      state.editingCharacterId = target.dataset.editCharacter;
      state.view = "characters";
      renderShell();
      render();
    }
    if (target.dataset.cancelEdit !== undefined) {
      state.editingCharacterId = null;
      render();
    }
    if (target.dataset.openReviewState) {
      state.reviewState = target.dataset.openReviewState;
      state.correctionAssetId = null;
      state.view = "review";
      render();
    }
    if (target.dataset.correctAsset) {
      const asset = state.data.assets.find((item) => String(item.id) === String(target.dataset.correctAsset));
      if (!asset) throw new Error("Asset nao encontrado.");
      state.selectedCharacterId = asset.characterId;
      state.reviewState = asset.state;
      state.correctionAssetId = String(asset.id);
      state.view = "review";
      renderShell();
      render();
      window.requestAnimationFrame(() => document.querySelector('textarea[name="instruction"]')?.focus());
    }
    if (target.dataset.generateState) {
      const character = selectedCharacter();
      if (!character) throw new Error("Selecione um personagem.");
      await generateState(character, target.dataset.generateState);
    }
    if (target.dataset.continueCharacter) {
      await runOperation(
        {
          type: "continue_character",
          id: target.dataset.continueCharacter,
          label: "Preparando proximo passo",
          detail: "Abrindo revisao ou iniciando a geracao necessaria.",
        },
        () => continueCharacter(target.dataset.continueCharacter),
        { reload: false },
      );
    }
    if (target.dataset.exportCharacter) {
      const characterId = target.dataset.exportCharacter;
      await runOperation(
        {
          type: "export_character",
          id: characterId,
          label: "Exportando pacote",
          detail: "Montando references, states e a pasta runtime pronta para src/assets.",
        },
        () => downloadCharacterPackage(characterId),
        { reload: false },
      );
    }
    if (target.dataset.sendCharacterReferences) {
      const characterId = target.dataset.sendCharacterReferences;
      const result = await runOperation(
        {
          type: "send_references",
          id: characterId,
          label: "Enviando para referencias",
          detail: "Promovendo assets aprovados para a galeria de estilo.",
        },
        () => api(`/api/characters/${encodeURIComponent(characterId)}/send-to-references`, {
          method: "POST",
          body: "{}",
        }),
      );
      alert(`Referencias enviadas: ${result.exported}. Criadas: ${result.created}. Atualizadas: ${result.updated}.`);
      state.view = "references";
      render();
    }
    if (target.dataset.deleteCharacter) {
      state.pendingDeleteCharacterId = target.dataset.deleteCharacter;
      renderModal();
    }
    if (target.dataset.cancelDelete !== undefined) {
      state.pendingDeleteCharacterId = null;
      renderModal();
    }
    if (target.dataset.confirmDeleteCharacter) {
      const characterId = target.dataset.confirmDeleteCharacter;
      await runOperation(
        {
          type: "delete_character",
          id: characterId,
          label: "Removendo personagem",
          detail: "Apagando lista, estados, assets no banco, jobs e mensagens.",
        },
        async () => {
          await api(`/api/characters/${encodeURIComponent(characterId)}`, { method: "DELETE" });
          state.pendingDeleteCharacterId = null;
          if (state.editingCharacterId === characterId) state.editingCharacterId = null;
          if (state.selectedCharacterId === characterId) state.selectedCharacterId = null;
        },
      );
    }
    if (target.dataset.validateAsset) {
      const assetId = Number(target.dataset.validateAsset);
      await runOperation(
        {
          type: "validate_asset",
          id: assetId,
          label: `Validando asset #${assetId}`,
          detail: "Checando alpha, fundo, margens, baseline, escala aparente, tamanho e quantidade de frames.",
        },
        () => api("/api/assets/validate", { method: "POST", body: JSON.stringify({ assetId }) }),
      );
    }
    if (target.dataset.acceptAsset) {
      const assetId = Number(target.dataset.acceptAsset);
      const confirmed = window.confirm(
        "Aceitar este asset mesmo com falha na validacao tecnica? Os avisos continuarao no relatorio, mas o estado sera liberado para os proximos passos.",
      );
      if (confirmed) {
        await runOperation(
          {
            type: "accept_asset",
            id: assetId,
            label: `Aceitando asset #${assetId}`,
            detail: "Registrando a excecao e liberando a continuidade da producao.",
          },
          () => api("/api/assets/approve", {
            method: "POST",
            body: JSON.stringify({ assetId, allowValidationFailure: true }),
          }),
        );
      }
    }
    if (target.dataset.approveAsset) {
      const assetId = Number(target.dataset.approveAsset);
      await runOperation(
        {
          type: "approve_asset",
          id: assetId,
          label: `Aprovando asset #${assetId}`,
          detail: "Revalidando tecnicamente e exportando a versao de runtime.",
        },
        () => api("/api/assets/approve", { method: "POST", body: JSON.stringify({ assetId }) }),
      );
    }
    if (target.dataset.toggleReference) {
      const referenceId = target.dataset.toggleReference;
      await runOperation(
        {
          type: "toggle_reference",
          id: referenceId,
          label: "Atualizando referencia",
          detail: "Salvando o estado ativo/inativo.",
        },
        () => api(`/api/references/${referenceId}`, {
          method: "PATCH",
          body: JSON.stringify({ active: target.dataset.active === "1" }),
        }),
      );
    }
    if (target.dataset.generateItemIcon) {
      await generateItemIcon(target.dataset.generateItemIcon);
    }
    if (target.dataset.exportItemIcons !== undefined) {
      await runOperation(
        {
          type: "export_item_icons",
          label: "Exportando icones",
          detail: "Montando o pacote com PNGs, manifesto JSON e CSV do catalogo.",
        },
        downloadItemIconPackage,
      );
    }
    if (target.dataset.generateAllItemIcons !== undefined) {
      await generateAllItemIcons();
    }
    if (target.dataset.generateSkillVfx) {
      await generateSkillVfx(target.dataset.generateSkillVfx);
    }
    if (target.dataset.exportSkillVfx !== undefined) {
      await runOperation(
        {
          type: "export_skill_vfx",
          label: "Exportando VFX",
          detail: "Montando sheets, frames individuais, previews, manifesto JSON e CSV do catalogo.",
        },
        downloadSkillVfxPackage,
      );
    }
    if (target.dataset.generateAllSkillVfx !== undefined) {
      await generateAllSkillVfx();
    }
    if (target.dataset.selectSkillVfx) {
      state.selectedSkillKey = target.dataset.selectSkillVfx;
      state.view = "skill-vfx";
      renderShell();
      render();
    }
    if (target.dataset.validateSkillVfx) {
      const skillKey = target.dataset.validateSkillVfx;
      await runOperation(
        {
          type: "validate_skill_vfx",
          id: skillKey,
          label: "Validando VFX",
          detail: "Checando alpha, margens, quantidade de frames e consistencia da sheet.",
        },
        () => api("/api/skill-vfx/validate", { method: "POST", body: JSON.stringify({ skillKey }) }),
      );
    }
    if (target.dataset.approveSkillVfx) {
      const skillKey = target.dataset.approveSkillVfx;
      await runOperation(
        {
          type: "approve_skill_vfx",
          id: skillKey,
          label: "Aprovando VFX",
          detail: "Revalidando a sheet e liberando-a para exportacao.",
        },
        () => api("/api/skill-vfx/approve", { method: "POST", body: JSON.stringify({ skillKey }) }),
      );
    }
    if (target.dataset.acceptSkillVfx) {
      const skillKey = target.dataset.acceptSkillVfx;
      if (window.confirm("Aceitar este VFX mesmo com falha na validacao tecnica?")) {
        await runOperation(
          {
            type: "approve_skill_vfx",
            id: skillKey,
            label: "Aceitando VFX",
            detail: "Registrando a excecao e liberando o VFX.",
          },
          () => api("/api/skill-vfx/approve", {
            method: "POST",
            body: JSON.stringify({ skillKey, allowValidationFailure: true }),
          }),
        );
      }
    }
    if (target.dataset.selectItemIcon) {
      state.selectedItemKey = target.dataset.selectItemIcon;
      state.view = "icons";
      renderShell();
      render();
    }
    if (target.dataset.validateItemIcon) {
      const itemKey = target.dataset.validateItemIcon;
      await runOperation(
        {
          type: "validate_item_icon",
          id: itemKey,
          label: "Validando icone",
          detail: "Checando PNG 512x512, alpha, margens e centralizacao.",
        },
        () => api("/api/item-icons/validate", { method: "POST", body: JSON.stringify({ itemKey }) }),
      );
    }
    if (target.dataset.approveItemIcon) {
      const itemKey = target.dataset.approveItemIcon;
      await runOperation(
        {
          type: "approve_item_icon",
          id: itemKey,
          label: "Aprovando icone",
          detail: "Revalidando o arquivo e liberando-o para uso no jogo.",
        },
        () => api("/api/item-icons/approve", { method: "POST", body: JSON.stringify({ itemKey }) }),
      );
    }
    if (target.dataset.acceptItemIcon) {
      const itemKey = target.dataset.acceptItemIcon;
      if (window.confirm("Aceitar este icone mesmo com falha na validacao tecnica?")) {
        await runOperation(
          {
            type: "approve_item_icon",
            id: itemKey,
            label: "Aceitando icone",
            detail: "Registrando a excecao e liberando o icone.",
          },
          () => api("/api/item-icons/approve", {
            method: "POST",
            body: JSON.stringify({ itemKey, allowValidationFailure: true }),
          }),
        );
      }
    }
    if (target.dataset.syncCatalog !== undefined) {
      await runOperation(
        {
          type: "sync_catalog",
          label: "Sincronizando JSON",
          detail: "Atualizando o catalogo a partir do banco ativo.",
        },
        () => api("/api/sync-catalog", { method: "POST", body: "{}" }),
      );
    }
    if (target.dataset.refresh !== undefined) {
      await runOperation(
        {
          type: "refresh",
          label: "Atualizando dados",
          detail: "Buscando personagens, assets, jobs e referencias.",
        },
        refreshData,
        { reload: false },
      );
    }
    if (target.dataset.importCsv !== undefined) {
      document.querySelector("#characterCsvInput")?.click();
    }
    if (target.dataset.importItemIcons !== undefined) {
      document.querySelector("#itemIconCsvInput")?.click();
    }
    if (target.dataset.importSkillVfx !== undefined) {
      document.querySelector("#skillVfxCsvInput")?.click();
    }
    if (target.dataset.migrateSupabase !== undefined) {
      const result = await runOperation(
        {
          type: "migrate_supabase",
          label: "Migrando dados locais",
          detail: "Enviando personagens, assets e referencias para o Supabase.",
        },
        () => api("/api/supabase/migrate-local", { method: "POST", body: "{}" }),
      );
      alert(`Migracao concluida. Personagens: ${result.characters}. Assets: ${result.assets}. Referencias: ${result.references}. Icones: ${result.itemIcons || 0}. VFX: ${result.skillVfx || 0}.`);
    }
  } catch (error) {
    alert(error.message);
  }
});

document.addEventListener("change", async (event) => {
  if (event.target === characterSelect) {
    state.selectedCharacterId = characterSelect.value;
    render();
  }
  if (event.target?.id === "reviewStateSelect") {
    state.reviewState = event.target.value;
    state.correctionAssetId = null;
    render();
  }
  if (event.target?.dataset.iconFilter) {
    state.iconFilters[event.target.dataset.iconFilter] = event.target.value;
    render();
  }
  if (event.target?.dataset.skillVfxFilter) {
    state.skillVfxFilters[event.target.dataset.skillVfxFilter] = event.target.value;
    render();
  }
  if (event.target?.id === "itemIconCsvInput") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const csv = await file.text();
      const result = await runOperation(
        {
          type: "import_item_icons",
          label: "Importando catalogo de icones",
          detail: "Criando ou atualizando os itens no banco ativo.",
        },
        () => api("/api/item-icons/import-csv", {
          method: "POST",
          body: JSON.stringify({ csv }),
        }),
      );
      alert(`Importados: ${result.imported}. Criados: ${result.created}. Atualizados: ${result.updated}. Ignorados: ${result.skipped.length}.`);
      event.target.value = "";
    } catch (error) {
      state.operation = null;
      state.busy = false;
      alert(error.message);
      event.target.value = "";
      render();
    }
  }
  if (event.target?.id === "skillVfxCsvInput") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const csv = await file.text();
      const result = await runOperation(
        {
          type: "import_skill_vfx",
          label: "Importando catalogo de VFX",
          detail: "Criando ou atualizando as skills no banco ativo.",
        },
        () => api("/api/skill-vfx/import-csv", {
          method: "POST",
          body: JSON.stringify({ csv }),
        }),
      );
      alert(`Importados: ${result.imported}. Criados: ${result.created}. Atualizados: ${result.updated}. Ignorados: ${result.skipped.length}.`);
      event.target.value = "";
    } catch (error) {
      state.operation = null;
      state.busy = false;
      alert(error.message);
      event.target.value = "";
      render();
    }
  }
  if (event.target?.id === "characterCsvInput") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const csv = await file.text();
      const result = await runOperation(
        {
          type: "import_csv",
          label: "Importando CSV",
          detail: "Criando ou atualizando personagens e estados iniciais.",
        },
        () => api("/api/characters/import-csv", {
          method: "POST",
          body: JSON.stringify({ csv }),
        }),
      );
      alert(`Importados: ${result.imported}. Criados: ${result.created}. Atualizados: ${result.updated}. Ignorados: ${result.skipped.length}.`);
      event.target.value = "";
    } catch (error) {
      state.operation = null;
      state.busy = false;
      alert(error.message);
      event.target.value = "";
      render();
    }
  }
});

document.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    if (form.id === "newCharacterForm") {
      const body = Object.fromEntries(new FormData(form).entries());
      body.firstStage = Number(body.firstStage || 1);
      await runOperation(
        {
          type: "create_character",
          label: "Criando personagem",
          detail: "Registrando o personagem e preparando os estados de producao.",
        },
        async () => {
          const character = await api("/api/characters", { method: "POST", body: JSON.stringify(body) });
          state.selectedCharacterId = character.id;
          state.view = "characters";
        },
      );
    }
    if (form.id === "editCharacterForm") {
      const body = Object.fromEntries(new FormData(form).entries());
      const characterId = form.dataset.characterId;
      body.firstStage = Number(body.firstStage || 1);
      await runOperation(
        {
          type: "update_character",
          id: characterId,
          label: "Salvando personagem",
          detail: "Atualizando os dados usados nas proximas geracoes.",
        },
        async () => {
          await api(`/api/characters/${encodeURIComponent(characterId)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          });
          state.selectedCharacterId = characterId;
          state.editingCharacterId = null;
          state.view = "characters";
        },
      );
    }
    if (form.id === "newReferenceForm") {
      const body = Object.fromEntries(new FormData(form).entries());
      await runOperation(
        {
          type: "create_reference",
          label: "Adicionando referencia",
          detail: "Salvando a imagem de referencia no banco ativo.",
        },
        () => api("/api/references", { method: "POST", body: JSON.stringify(body) }),
      );
    }
    if (form.id === "itemIconGenerationForm") {
      const itemKey = form.dataset.itemKey;
      const item = itemIcons().find((entry) => entry.itemKey === itemKey);
      if (!item) throw new Error("Item icon nao encontrado.");
      const data = new FormData(form);
      const instruction = String(data.get("instruction") || "").trim();
      const sourceItemKey = item.path || item.storagePath ? item.itemKey : "";
      state.selectedItemKey = itemKey;
      await runOperation(
        {
          type: "generate_item_icon",
          id: itemKey,
          label: item.path || item.storagePath ? `Corrigindo ${item.name}` : `Gerando ${item.name}`,
          detail: "Gerando PNG transparente 512x512 e executando a validacao tecnica.",
        },
        () => api("/api/item-icons/generate", {
          method: "POST",
          body: JSON.stringify({
            itemKey,
            sourceItemKey,
            instruction,
            referenceIds: data.get("useReferences") ? activeReferenceIds("") : [],
          }),
        }),
      );
    }
    if (form.id === "skillVfxGenerationForm") {
      const skillKey = form.dataset.skillKey;
      const skill = skillVfxItems().find((entry) => entry.skillKey === skillKey);
      if (!skill) throw new Error("Skill VFX nao encontrada.");
      const data = new FormData(form);
      const instruction = String(data.get("instruction") || "").trim();
      const sourceSkillKey = skill.path || skill.storagePath ? skill.skillKey : "";
      state.selectedSkillKey = skillKey;
      await runOperation(
        {
          type: "generate_skill_vfx",
          id: skillKey,
          label: sourceSkillKey ? `Corrigindo ${skill.name}` : `Gerando ${skill.name}`,
          detail: "Gerando sprite sheet transparente e executando a validacao tecnica dos frames.",
        },
        () => api("/api/skill-vfx/generate", {
          method: "POST",
          body: JSON.stringify({
            skillKey,
            sourceSkillKey,
            instruction,
            referenceIds: data.get("useReferences") ? activeReferenceIds("") : [],
          }),
        }),
      );
    }
    if (form.id === "generationForm") {
      const character = selectedCharacter();
      const data = new FormData(form);
      const instruction = String(data.get("instruction") || "").trim();
      if (!instruction) throw new Error("Escreva a correcao antes de enviar.");
      const referenceIds = data.get("useReferences") ? activeReferenceIds(character.id) : [];
      const sourceAssetId = data.get("sourceAssetId");
      await runGenerationRequest({
        character,
        stateName: state.reviewState,
        sourceAssetId,
        referenceIds,
        instruction,
        label: sourceAssetId
          ? `Corrigindo asset #${sourceAssetId} de ${character.displayName}`
          : `Gerando nova versao de ${character.displayName}`,
      });
    }
  } catch (error) {
    state.busy = false;
    state.pendingGeneration = null;
    state.operation = null;
    alert(error.message);
    render();
  }
});

refreshButton.addEventListener("click", () => {
  runOperation(
    {
      type: "refresh",
      label: "Atualizando dados",
      detail: "Buscando personagens, assets, jobs e referencias.",
    },
    refreshData,
    { reload: false },
  ).catch((error) => {
    state.busy = false;
    state.operation = null;
    alert(error.message);
    render();
  });
});

load().catch((error) => {
  app.innerHTML = `<div class="notice">${escapeHtml(error.message)}</div>`;
});
