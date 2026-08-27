const state = {
  data: null,
  view: "dashboard",
  selectedCharacterId: null,
  reviewState: "idle",
  busy: false,
  pendingDeleteCharacterId: null,
};

const app = document.querySelector("#app");
const viewTitle = document.querySelector("#viewTitle");
const viewSubtitle = document.querySelector("#viewSubtitle");
const characterSelect = document.querySelector("#characterSelect");
const apiStatus = document.querySelector("#apiStatus");
const apiLabel = document.querySelector("#apiLabel");

const stateOrder = ["concept", "idle", "run", "attack", "hit", "death"];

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

function activeReferenceIds(characterId) {
  return state.data.references
    .filter((reference) => reference.active && (!reference.characterId || reference.characterId === characterId))
    .map((reference) => reference.id);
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

async function load() {
  state.data = await api("/api/bootstrap");
  if (!state.selectedCharacterId && state.data.characters[0]) {
    state.selectedCharacterId = state.data.characters[0].id;
  }
  renderShell();
  render();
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
        <button class="button secondary" data-cancel-delete>Cancelar</button>
        <button class="button danger" data-confirm-delete-character="${escapeHtml(character.id)}">Remover</button>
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
        <div class="panel-head"><h2>${escapeHtml(character.displayName)}</h2><span class="pill ${badgeClass(character.approvalStatus)}">${escapeHtml(character.approvalStatus)}</span></div>
        <div class="panel-body table-wrap">
          <table>
            <thead><tr><th>Estado</th><th>Status</th><th>Frames</th><th>Preview</th><th>Arquivo</th></tr></thead>
            <tbody>
              ${characterStates.map((item) => `
                <tr>
                  <td>${escapeHtml(item.state)}</td>
                  <td><span class="pill ${badgeClass(item.status)}">${escapeHtml(item.status)}</span></td>
                  <td>${item.frames || "-"}</td>
                  <td>${item.animatedPreview || item.animatedPreviewUrl ? `<a class="path" href="${item.animatedPreviewUrl || mediaUrl(item.animatedPreview)}" target="_blank">abrir</a>` : "-"}</td>
                  <td class="path">${escapeHtml(item.storagePath || item.path || "-")}</td>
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
            <button class="small-button" data-import-csv>Importar CSV</button>
            ${state.data.api.backend === "supabase" ? `<button class="small-button primary" data-migrate-supabase>Migrar local</button>` : ""}
            <button class="small-button" data-sync-catalog>Sincronizar JSON</button>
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
          <div class="wide"><button class="button" type="submit">Criar</button></div>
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
                <button class="small-button primary" data-send-character-references="${escapeHtml(character.id)}">Enviar para referencias</button>
                <button class="small-button danger" data-delete-character="${escapeHtml(character.id)}">Remover</button>
              </div>
            </td>
          </tr>
        `).join("")}
      </tbody>
    </table>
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
  setTitle("Revisao", `${character.displayName} - ${state.reviewState}`);
  app.innerHTML = `
    <div class="review-layout">
      <section class="panel">
        <div class="panel-head">
          <h2>Assets</h2>
          <select id="reviewStateSelect">
            ${stateOrder.map((item) => `<option value="${item}" ${item === state.reviewState ? "selected" : ""}>${item}</option>`).join("")}
          </select>
        </div>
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
        <form id="generationForm" class="panel-body chat-controls">
          <div class="inline-controls">
            <select name="sourceAssetId">
              <option value="">Sem asset alvo</option>
              ${assets.map((asset) => `<option value="${escapeHtml(asset.id)}">${escapeHtml(`#${asset.id} ${(asset.path || asset.storagePath || "asset").split("/").at(-1)}`)}</option>`).join("")}
            </select>
            <label class="toggle"><input type="checkbox" name="useReferences" checked> referencias ativas</label>
          </div>
          ${state.data.api.imageGenerationEnabled ? "" : `<div class="notice">OPENAI_API_KEY nao esta configurada. O chat vai salvar o job e o prompt no banco local.</div>`}
          <textarea name="instruction" required placeholder="Ex.: refazer apenas o frame 4 do death; manter o capuz e corrigir a mao da adaga"></textarea>
          <div class="inline-controls">
            <button class="button" type="submit" ${state.busy ? "disabled" : ""}>Enviar</button>
            <button class="button secondary" type="button" data-sync-catalog>Sincronizar JSON</button>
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
        <div class="path">${escapeHtml(asset.storagePath || asset.path)}</div>
        <div class="asset-actions">
          <button class="small-button" data-validate-asset="${asset.id}">Validar</button>
          <button class="small-button primary" data-approve-asset="${asset.id}">Aprovar</button>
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
        <div class="panel-head"><h2>Galeria</h2><button class="small-button" data-refresh>Revarrer</button></div>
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
          <div class="wide"><button class="button" type="submit">Adicionar</button></div>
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
          <button class="small-button" data-toggle-reference="${reference.id}" data-active="${reference.active ? "0" : "1"}">${reference.active ? "Desativar" : "Ativar"}</button>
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
    if (target.dataset.sendCharacterReferences) {
      const result = await api(`/api/characters/${encodeURIComponent(target.dataset.sendCharacterReferences)}/send-to-references`, {
        method: "POST",
        body: "{}",
      });
      alert(`Referencias enviadas: ${result.exported}. Criadas: ${result.created}. Atualizadas: ${result.updated}.`);
      state.view = "references";
      await load();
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
      await api(`/api/characters/${encodeURIComponent(characterId)}`, { method: "DELETE" });
      state.pendingDeleteCharacterId = null;
      if (state.selectedCharacterId === characterId) state.selectedCharacterId = null;
      await load();
    }
    if (target.dataset.validateAsset) {
      await api("/api/assets/validate", { method: "POST", body: JSON.stringify({ assetId: Number(target.dataset.validateAsset) }) });
      await load();
    }
    if (target.dataset.approveAsset) {
      await api("/api/assets/approve", { method: "POST", body: JSON.stringify({ assetId: Number(target.dataset.approveAsset) }) });
      await load();
    }
    if (target.dataset.toggleReference) {
      await api(`/api/references/${target.dataset.toggleReference}`, {
        method: "PATCH",
        body: JSON.stringify({ active: target.dataset.active === "1" }),
      });
      await load();
    }
    if (target.dataset.syncCatalog !== undefined) {
      await api("/api/sync-catalog", { method: "POST", body: "{}" });
      await load();
    }
    if (target.dataset.refresh !== undefined) {
      await load();
    }
    if (target.dataset.importCsv !== undefined) {
      document.querySelector("#characterCsvInput")?.click();
    }
    if (target.dataset.migrateSupabase !== undefined) {
      const result = await api("/api/supabase/migrate-local", { method: "POST", body: "{}" });
      alert(`Migracao concluida. Personagens: ${result.characters}. Assets: ${result.assets}. Referencias: ${result.references}.`);
      await load();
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
    render();
  }
  if (event.target?.id === "characterCsvInput") {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const csv = await file.text();
      const result = await api("/api/characters/import-csv", {
        method: "POST",
        body: JSON.stringify({ csv }),
      });
      alert(`Importados: ${result.imported}. Criados: ${result.created}. Atualizados: ${result.updated}. Ignorados: ${result.skipped.length}.`);
      event.target.value = "";
      await load();
    } catch (error) {
      alert(error.message);
      event.target.value = "";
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
      const character = await api("/api/characters", { method: "POST", body: JSON.stringify(body) });
      state.selectedCharacterId = character.id;
      state.view = "characters";
      await load();
    }
    if (form.id === "newReferenceForm") {
      const body = Object.fromEntries(new FormData(form).entries());
      await api("/api/references", { method: "POST", body: JSON.stringify(body) });
      await load();
    }
    if (form.id === "generationForm") {
      const character = selectedCharacter();
      const data = new FormData(form);
      const referenceIds = data.get("useReferences") ? activeReferenceIds(character.id) : [];
      state.busy = true;
      render();
      await api("/api/generation", {
        method: "POST",
        body: JSON.stringify({
          characterId: character.id,
          state: state.reviewState,
          sourceAssetId: data.get("sourceAssetId"),
          referenceIds,
          instruction: data.get("instruction"),
        }),
      });
      state.busy = false;
      await load();
      state.view = "review";
      render();
    }
  } catch (error) {
    state.busy = false;
    alert(error.message);
    render();
  }
});

document.querySelector("#refreshButton").addEventListener("click", load);

load().catch((error) => {
  app.innerHTML = `<div class="notice">${escapeHtml(error.message)}</div>`;
});
