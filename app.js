if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
}

const STORAGE_KEY = "tja_agenda_v3_4_state";

const state = {
  savedPlates: [],
  calc: { baseSalary: 950, mealAllowance: 6.0, workDays: 21, extraHours: 0 },
  entries: [],
  loadedSources: { FROTA: null, CONTRATADOS: null }
};

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.savedPlates)) state.savedPlates = parsed.savedPlates;
    if (parsed.calc) state.calc = { ...state.calc, ...parsed.calc };
  } catch (e) {
    console.warn("Erro ao carregar estado local:", e);
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      savedPlates: state.savedPlates,
      calc: state.calc
    }));
  } catch (e) {
    console.warn("Erro ao guardar estado local:", e);
  }
}

function logInfo(msg) {
  const el = document.getElementById("debugLog");
  if (!el) return;
  const now = new Date().toLocaleTimeString("pt-PT");
  el.textContent = `[${now}] ${msg}\n` + el.textContent;
}

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(javascript:|data:|mailto:|tel:|about:|blob:)/i.test(trimmed)) return null;
  if (/^(#|n\/a|na|null|undefined|sem link|erro)$/i.test(trimmed)) return null;
  try {
    const urlObj = new URL(trimmed);
    if (!["http:", "https:"].includes(urlObj.protocol)) return null;
    if (!urlObj.hostname || !urlObj.hostname.includes(".")) return null;
    return urlObj.href;
  } catch {
    return null;
  }
}

function rectsOverlap(a, b, padX = 12, padY = 10) {
  if (!a || !b) return false;
  return !(
    a.x2 + padX < b.x1 ||
    a.x1 - padX > b.x2 ||
    a.y2 + padY < b.y1 ||
    a.y1 - padY > b.y2
  );
}

async function parsePdfStrict(file, sourceName) {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const extractedEntries = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const annotations = await page.getAnnotations({ intent: "display" });

    const pageLinks = [];
    for (const ann of annotations) {
      if (ann.subtype === "Link") {
        const validUrl = normalizeUrl(ann.url || ann.unsafeUrl || "");
        if (validUrl && Array.isArray(ann.rect) && ann.rect.length === 4) {
          const [x1, y1, x2, y2] = pdfjsLib.Util.normalizeRect(ann.rect);
          pageLinks.push({
            url: validUrl,
            rect: { x1, y1, x2, y2 }
          });
        }
      }
    }

    const items = textContent.items
      .filter(it => it.str && it.str.trim().length > 0 && Array.isArray(it.transform))
      .map(it => ({
        str: it.str.trim(),
        x: it.transform[4],
        y: it.transform[5],
        width: it.width || 0,
        height: it.height || 10
      }));

    items.sort((a, b) => {
      const dy = Math.abs(a.y - b.y);
      if (dy > 5) return b.y - a.y;
      return a.x - b.x;
    });

    const lines = [];
    for (const item of items) {
      let line = lines.find(l => Math.abs(l.y - item.y) <= 5);
      if (!line) {
        line = {
          y: item.y,
          x1: item.x,
          x2: item.x + item.width,
          y1: item.y,
          y2: item.y + item.height,
          parts: [item.str]
        };
        lines.push(line);
      } else {
        line.parts.push(item.str);
        line.x1 = Math.min(line.x1, item.x);
        line.x2 = Math.max(line.x2, item.x + item.width);
        line.y1 = Math.min(line.y1, item.y);
        line.y2 = Math.max(line.y2, item.y + item.height);
      }
    }

    const plateRegex = /\b([A-Z]{2}-\d{2}-[A-Z]{2}|\d{2}-[A-Z]{2}-\d{2}|\d{2}-\d{2}-[A-Z]{2}|[A-Z]{2}-\d{2}-\d{2})\b/i;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i].parts.join(" ");
      const match = lineText.match(plateRegex);
      if (!match) continue;

      const plate = match[1].toUpperCase();
      const contextLines = [lines[i]];
      for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
        const nextText = lines[j].parts.join(" ");
        if (plateRegex.test(nextText)) break;
        contextLines.push(lines[j]);
      }

      const blockRect = {
        x1: Math.min(...contextLines.map(l => l.x1)),
        y1: Math.min(...contextLines.map(l => l.y1)),
        x2: Math.max(...contextLines.map(l => l.x2)),
        y2: Math.max(...contextLines.map(l => l.y2))
      };

      const matchedLink = pageLinks.find(lnk => rectsOverlap(lnk.rect, blockRect, 14, 10));
      const verifiedUrl = matchedLink ? matchedLink.url : null;

      extractedEntries.push({
        id: `${sourceName}-p${pageNum}-l${i}-${plate}`,
        source: sourceName,
        fileName: file.name,
        page: pageNum,
        plate,
        text: contextLines.map(l => l.parts.join(" ")).join(" | "),
        url: verifiedUrl
      });
    }
  }

  return extractedEntries;
}

function refreshEntries() {
  const all = [];
  if (state.loadedSources.FROTA?.entries) all.push(...state.loadedSources.FROTA.entries);
  if (state.loadedSources.CONTRATADOS?.entries) all.push(...state.loadedSources.CONTRATADOS.entries);
  state.entries = all;

  const badge = document.getElementById("pdfStatusBadge");
  const countLoaded = [state.loadedSources.FROTA, state.loadedSources.CONTRATADOS].filter(Boolean).length;
  if (countLoaded === 0) {
    badge.textContent = "Sem PDFs";
    badge.className = "status-pill";
  } else {
    badge.textContent = `${state.entries.length} registos`;
    badge.className = "status-pill ok";
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, "&#39;");
}

function renderResults() {
  const query = (document.getElementById("searchInput").value || "").trim().toLowerCase();
  const sourceFilter = document.getElementById("filterSource").value;
  const container = document.getElementById("resultsList");
  const countEl = document.getElementById("resultsCount");

  const filtered = state.entries.filter(item => {
    if (sourceFilter !== "ALL" && item.source !== sourceFilter) return false;
    if (!query) return true;
    return (
      item.plate.toLowerCase().includes(query) ||
      item.text.toLowerCase().includes(query)
    );
  });

  countEl.textContent = `${filtered.length} registos`;

  if (filtered.length === 0) {
    container.innerHTML = `<p class="muted">Nenhum registo encontrado para o filtro atual.</p>`;
    return;
  }

  container.innerHTML = filtered.map(item => {
    const linkHtml = item.url
      ? `<a class="route-link" href="${escapeAttr(item.url)}" target="_blank" rel="noopener noreferrer">Abrir Folha de Rota (Verificada)</a>`
      : `<span class="no-link-note">Sem ligação válida associada no PDF (não assumida)</span>`;

    return `
      <div class="result-item">
        <div class="result-header">
          <span class="plate-badge">${escapeHtml(item.plate)}</span>
          <span class="source-tag">${escapeHtml(item.source)} • Pág. ${item.page}</span>
        </div>
        <div class="snippet">${escapeHtml(item.text)}</div>
        ${linkHtml}
      </div>
    `;
  }).join("");
}

function renderSavedPlates() {
  const wrap = document.getElementById("savedPlatesContainer");
  if (!state.savedPlates.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = state.savedPlates.map(p =>
    `<span class="chip" data-plate="${escapeAttr(p)}">${escapeHtml(p)}</span>`
  ).join("");

  wrap.querySelectorAll(".chip").forEach(chip => {
    chip.addEventListener("click", () => {
      document.getElementById("searchInput").value = chip.dataset.plate;
      renderResults();
    });
  });
}

function updateCalc() {
  const base = parseFloat(document.getElementById("baseSalary").value) || 0;
  const meal = parseFloat(document.getElementById("mealAllowance").value) || 0;
  const days = parseFloat(document.getElementById("workDays").value) || 0;
  const extra = parseFloat(document.getElementById("extraHours").value) || 0;

  state.calc = { baseSalary: base, mealAllowance: meal, workDays: days, extraHours: extra };
  saveState();

  const mealTotal = meal * days;
  const grossTotal = base + mealTotal + extra;

  document.getElementById("kpiMeal").textContent = `${mealTotal.toFixed(2).replace(".", ",")} €`;
  document.getElementById("kpiGross").textContent = `${grossTotal.toFixed(2).replace(".", ",")} €`;
}

function setupDropzone(dropId, inputId, infoId, sourceKey) {
  const drop = document.getElementById(dropId);
  const input = document.getElementById(inputId);
  const info = document.getElementById(infoId);

  drop.addEventListener("click", () => input.click());
  drop.addEventListener("dragover", e => {
    e.preventDefault();
    drop.classList.add("dragover");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("dragover"));
  drop.addEventListener("drop", async e => {
    e.preventDefault();
    drop.classList.remove("dragover");
    const file = e.dataTransfer.files?.[0];
    if (file) await handlePdfFile(file, sourceKey, info);
  });

  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (file) await handlePdfFile(file, sourceKey, info);
  });
}

async function handlePdfFile(file, sourceKey, infoEl) {
  try {
    infoEl.textContent = `A processar: ${file.name}...`;
    const entries = await parsePdfStrict(file, sourceKey);
    state.loadedSources[sourceKey] = { name: file.name, entries };
    infoEl.textContent = `${file.name} (${entries.length} registos)`;
    refreshEntries();
    renderResults();
    logInfo(`${sourceKey} carregado: ${file.name} (${entries.length} registos).`);
  } catch (err) {
    infoEl.textContent = `Erro ao ler ${file.name}`;
    logInfo(`Erro em ${sourceKey}: ${err.message || err}`);
  }
}

document.querySelectorAll(".nav-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(btn.dataset.tab).classList.add("active");
  });
});

setupDropzone("dropFrota", "fileFrota", "frotaInfo", "FROTA");
setupDropzone("dropContratados", "fileContratados", "contratadosInfo", "CONTRATADOS");

document.getElementById("btnSearch").addEventListener("click", renderResults);
document.getElementById("searchInput").addEventListener("input", renderResults);
document.getElementById("filterSource").addEventListener("change", renderResults);
document.getElementById("btnShowAll").addEventListener("click", () => {
  document.getElementById("searchInput").value = "";
  renderResults();
});

document.getElementById("btnSavePlate").addEventListener("click", () => {
  const val = (document.getElementById("searchInput").value || "").trim().toUpperCase();
  if (!val) return;
  if (!state.savedPlates.includes(val)) {
    state.savedPlates.unshift(val);
    state.savedPlates = state.savedPlates.slice(0, 12);
    saveState();
    renderSavedPlates();
    logInfo(`Matrícula guardada: ${val}`);
  }
});

document.getElementById("btnClearPdfs").addEventListener("click", () => {
  state.loadedSources = { FROTA: null, CONTRATADOS: null };
  document.getElementById("frotaInfo").textContent = "Nenhum ficheiro carregado";
  document.getElementById("contratadosInfo").textContent = "Nenhum ficheiro carregado";
  refreshEntries();
  renderResults();
  logInfo("PDFs limpos da memória.");
});

["baseSalary", "mealAllowance", "workDays", "extraHours"].forEach(id => {
  document.getElementById(id).addEventListener("input", updateCalc);
});

document.getElementById("btnExportJson").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({
    version: "3.4",
    savedPlates: state.savedPlates,
    calc: state.calc
  }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "agenda-motorista-tja-v3.4-backup.json";
  a.click();
  URL.revokeObjectURL(url);
  logInfo("Backup JSON exportado.");
});

document.getElementById("btnImportJsonTrigger").addEventListener("click", () => {
  document.getElementById("importJsonFile").click();
});

document.getElementById("importJsonFile").addEventListener("change", async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (Array.isArray(data.savedPlates)) state.savedPlates = data.savedPlates;
    if (data.calc) state.calc = { ...state.calc, ...data.calc };
    document.getElementById("baseSalary").value = state.calc.baseSalary;
    document.getElementById("mealAllowance").value = state.calc.mealAllowance;
    document.getElementById("workDays").value = state.calc.workDays;
    document.getElementById("extraHours").value = state.calc.extraHours;
    saveState();
    renderSavedPlates();
    updateCalc();
    logInfo(`Backup importado de ${file.name}.`);
  } catch (err) {
    logInfo(`Erro ao importar JSON: ${err.message || err}`);
  }
});

loadState();
document.getElementById("baseSalary").value = state.calc.baseSalary;
document.getElementById("mealAllowance").value = state.calc.mealAllowance;
document.getElementById("workDays").value = state.calc.workDays;
document.getElementById("extraHours").value = state.calc.extraHours;
renderSavedPlates();
updateCalc();
refreshEntries();
renderResults();
