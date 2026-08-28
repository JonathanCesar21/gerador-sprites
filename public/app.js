const state = {
  data: null,
  view: "dashboard",
  selectedCharacterId: null,
  reviewState: "idle",
  busy: false,
  pendingDeleteCharacterId: null,
  correctionAssetId: null,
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
  return assetsFor(characterId).some((asset) => asset.status === "approved")
    || statesFor(characterId).some((item) => item.status === "approved" && (item.path || item.storagePath));
}

function renderExportCharacterButton(character, className = "small-button") {
  const exportable = hasExportableAssets(character.id);
  const active = operationMatches("export_character", character.id);
  const disabled = state.busy || !exportable;
  const title = exportable
    ? "Baixa um ZIP com sheets, frames separados, previews e manifest.json."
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
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function refreshData() {
  state.data = await api("/api/bootstrap");
  if (!state.selectedCharacterId && state.data.characters[0]) {
    state.selectedCharacterId = state.data.characters[0].id;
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
        <div class="panel-head"><h2>Novo personagem</h2></div>
        <form id="newCharacterForm" class="panel-body form-grid">
          <div class="field"><label>Nome</label><input name="displayName" required></div>
          <div class="field"><label>ID tecnico</label><input name="id"></div>
          <div class="field"><label>Familia</label><input name="family" value="goblins"></div>
          <div class="field"><label>Funcao</label><input name="role" value="melee"></div>
          <div class="field"><label>Tier</label><input name="tier" value="common"></div>
          <div class="field"><label>Estagio</label><input name="firstStage" type="number" min="1" value="1"></div>
          <div class="field wide"><label>Silhueta</label><textarea name="silhouette"></textarea></div>
          <div class="field wide"><label>Roupa</label><input name="outfit"></div>
          <div class="field wide"><label>Arma</label><input name="weapon"></div>
          <div class="wide"><button class="button" type="submit" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("create_character"), "Criar", "Criando...")}</button></div>
        </form>
      </section>
    </div>
  `;
}

function renderCharactersTable() {
  return `
    <table>
      <thead><tr><th>Personagem</th><th>Familia</th><th>Role</th><th>Status</th><th>Proximo</th><th>Acoes</th></tr></thead>
      <tbody>
        ${state.data.characters.map((character) => `
          <tr>
            <td><strong>${escapeHtml(character.displayName)}</strong><div class="path">${escapeHtml(character.id)}</div></td>
            <td>${escapeHtml(character.family || "-")}</td>
            <td>${escapeHtml(character.role || "-")}</td>
            <td><span class="pill ${badgeClass(character.approvalStatus)}">${escapeHtml(character.approvalStatus)}</span></td>
            <td>${escapeHtml(character.nextAction || "-")}</td>
            <td>
              <div class="inline-controls">
                <button class="small-button" data-select-character="${escapeHtml(character.id)}">Abrir</button>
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
        ${blockedReason ? `<div class="notice action-notice">${escapeHtml(blockedReason)}</div>` : ""}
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
          <button class="small-button" data-validate-asset="${asset.id}" ${disabledAttr(state.busy)} title="Checa tamanho, alpha, fundo, margens, contagem de frames e gera relatorio tecnico.">${spinnerLabel(operationMatches("validate_asset", asset.id), "Validar", "Validando...")}</button>
          ${asset.status === "technical_pass_pending_visual_approval"
            ? `<button class="small-button primary" data-approve-asset="${asset.id}" ${disabledAttr(state.busy)}>${spinnerLabel(operationMatches("approve_asset", asset.id), "Aprovar", "Aprovando...")}</button>`
            : ""}
          ${asset.validationReport ? `<a class="small-button" href="${asset.validationReportUrl || mediaUrl(asset.validationReport)}" target="_blank">Relatorio</a>` : ""}
        </div>
      </div>
    </article>
  `;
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
  const sourceAsset = latestAssetForState(character.id, stateName);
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
      renderShell();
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
          detail: "Separando frames, incluindo previews e criando manifest.json.",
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
          detail: "Checando alpha, fundo, margens, baseline, tamanho e quantidade de frames.",
        },
        () => api("/api/assets/validate", { method: "POST", body: JSON.stringify({ assetId }) }),
      );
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
    if (target.dataset.migrateSupabase !== undefined) {
      const result = await runOperation(
        {
          type: "migrate_supabase",
          label: "Migrando dados locais",
          detail: "Enviando personagens, assets e referencias para o Supabase.",
        },
        () => api("/api/supabase/migrate-local", { method: "POST", body: "{}" }),
      );
      alert(`Migracao concluida. Personagens: ${result.characters}. Assets: ${result.assets}. Referencias: ${result.references}.`);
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
