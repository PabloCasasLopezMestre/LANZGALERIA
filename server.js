const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const OBRAS_DIR = path.join(PUBLIC_DIR, "obras");
const DATA_DIR = path.join(__dirname, "data");
const CATALOGO_FILE = path.join(DATA_DIR, "catalogo.json");
const LEADS_FILE = path.join(DATA_DIR, "leads.json");
const IMG_EXT = /\.(jpe?g|png|webp|avif)$/i;
const IS_PROD = process.env.RENDER === "true" || process.env.NODE_ENV === "production";

fs.mkdirSync(OBRAS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: "1mb" }));

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

function canAdmin(req) {
  const token = process.env.ADMIN_TOKEN;
  if (token) return req.headers["x-admin-token"] === token;
  return !IS_PROD;
}

function listObras() {
  const catalogo = readJson(CATALOGO_FILE, {});
  const files = fs
    .readdirSync(OBRAS_DIR)
    .filter((f) => IMG_EXT.test(f) && !f.startsWith("."))
    .sort((a, b) => a.localeCompare(b, "es", { numeric: true, sensitivity: "base" }));

  return files.map((archivo, idx) => {
    const meta = catalogo[archivo] || {};
    const num = String(idx + 1).padStart(2, "0");
    return {
      archivo,
      codigo: meta.codigo || `SL-${num}`,
      titulo: meta.titulo || `Obra ${num}`,
      anio: meta.anio || "",
      tecnica: meta.tecnica || "",
      medidas: meta.medidas || "",
      categoria: meta.categoria || "Colección",
      precio: meta.precio || "",
      estado: ["Disponible", "Reservada", "Vendida"].includes(meta.estado)
        ? meta.estado
        : "Disponible",
      notas: meta.notas || "",
      destacada: Boolean(meta.destacada),
      orden: Number.isFinite(Number(meta.orden)) ? Number(meta.orden) : idx + 1,
      url: `/obras/${encodeURIComponent(archivo)}`
    };
  }).sort((a, b) => a.orden - b.orden || a.codigo.localeCompare(b.codigo));
}

app.get("/healthz", (_req, res) => {
  res.status(200).send("ok");
});

app.get("/api/estado", (_req, res) => {
  const obras = listObras();
  res.json({
    ok: true,
    servicio: "sofia-lanz-galeria",
    entorno: IS_PROD ? "render" : "local",
    edicionHabilitada: Boolean(process.env.ADMIN_TOKEN) || !IS_PROD,
    totalObras: obras.length,
    disponibles: obras.filter((o) => o.estado === "Disponible").length,
    timestamp: new Date().toISOString()
  });
});

app.get("/api/obras", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ obras: listObras() });
});

app.put("/api/obras/:archivo", (req, res) => {
  if (!canAdmin(req)) {
    return res.status(401).json({
      error: IS_PROD
        ? "Edición protegida en producción. Configura y envía el header x-admin-token (ADMIN_TOKEN en Render)."
        : "Token administrativo inválido."
    });
  }

  const raw = req.params.archivo;
  const archivo = path.basename(raw);
  if (archivo !== raw || !IMG_EXT.test(archivo) || !fs.existsSync(path.join(OBRAS_DIR, archivo))) {
    return res.status(404).json({ error: "Archivo de obra no encontrado." });
  }

  const b = req.body || {};
  const catalogo = readJson(CATALOGO_FILE, {});
  const allowedStates = ["Disponible", "Reservada", "Vendida"];
  const estado = allowedStates.includes(b.estado) ? b.estado : "Disponible";

  if (b.destacada) {
    Object.keys(catalogo).forEach((k) => {
      if (catalogo[k]) catalogo[k].destacada = false;
    });
  }

  catalogo[archivo] = {
    codigo: String(b.codigo || "").trim().slice(0, 24),
    titulo: String(b.titulo || "").trim().slice(0, 120),
    anio: String(b.anio || "").trim().slice(0, 12),
    tecnica: String(b.tecnica || "").trim().slice(0, 120),
    medidas: String(b.medidas || "").trim().slice(0, 60),
    categoria: String(b.categoria || "Colección").trim().slice(0, 48),
    precio: String(b.precio || "").trim().slice(0, 48),
    estado,
    notas: String(b.notas || "").trim().slice(0, 600),
    destacada: Boolean(b.destacada),
    orden: Number.isFinite(Number(b.orden)) ? Number(b.orden) : undefined
  };

  writeJson(CATALOGO_FILE, catalogo);
  res.json({ ok: true, archivo, obras: listObras() });
});

app.post("/api/leads", async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || "").trim();
  const contacto = String(b.contacto || "").trim();
  if (!nombre || !contacto) {
    return res.status(400).json({ error: "Nombre y contacto son obligatorios." });
  }

  const lead = {
    id: `LD-${Date.now()}`,
    fecha: new Date().toISOString(),
    nombre: nombre.slice(0, 120),
    contacto: contacto.slice(0, 120),
    interes: String(b.interes || "Adquisición de obra").slice(0, 80),
    obras: Array.isArray(b.obras) ? b.obras.map((x) => String(x).slice(0, 120)).slice(0, 20) : [],
    mensaje: String(b.mensaje || "").trim().slice(0, 1200)
  };

  // Se registra siempre en logs de Render para que nunca se pierda aunque el disco sea efímero
  console.log("[SMARRT_LEAD]", JSON.stringify(lead));

  try {
    const leads = readJson(LEADS_FILE, []);
    leads.unshift(lead);
    writeJson(LEADS_FILE, leads.slice(0, 500));
  } catch (err) {
    console.error("No se pudo guardar leads.json:", err.message);
  }

  if (process.env.SMARRT_WEBHOOK_URL) {
    try {
      await fetch(process.env.SMARRT_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(lead)
      });
    } catch (err) {
      console.error("Error enviando webhook SMARRT:", err.message);
    }
  }

  res.status(201).json({ ok: true, lead });
});

app.get("/api/leads", (req, res) => {
  if (!canAdmin(req)) {
    return res.status(401).json({ error: "Se requiere ADMIN_TOKEN para consultar los leads." });
  }
  res.json({ leads: readJson(LEADS_FILE, []) });
});

app.get("/api/*", (_req, res) => {
  res.status(404).json({ error: "Endpoint no encontrado." });
});

app.use("/obras", express.static(OBRAS_DIR, { maxAge: "7d" }));
app.use(express.static(PUBLIC_DIR, { maxAge: "1h", index: false }));

app.get("*", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Sofía Lanz — Galería activa en http://0.0.0.0:${PORT} (${listObras().length} obras)`);
});
