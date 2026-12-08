// ============================================================================
// content.js — Hautomatique v3 (délégation CSP via background.js)
// Pipeline : 1) scan local → 2) background FETCH_GEMINI → 3) remplissage local
// Le fetch Gemini NE se fait plus ici (CSP des sites stricts le bloquaient).
// Le prompt système vit désormais dans background.js (source de vérité).
// ============================================================================

// --- Erreurs codées : le popup affiche un visuel différent selon e.code ---
function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// --- Écouteurs : FILL (popup / headless) + PING + PROBE (relevé de ciblage des frames) ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.action === "HAUTOMATIQUE_PING") {
    sendResponse({ ok: true, pong: true });
    return false;
  }
  // --- Relevé de ciblage : le background choisit quelle frame remplir ---
  // (portails ATS : le formulaire vit dans une iframe #icims_content_iframe,
  //  pas dans le frame principal). Le rapport part par runtime.sendMessage car
  //  la réponse classique de tabs.sendMessage ne vient que de la 1re frame.
  //  Aucune donnée sensible : href + compteurs uniquement.
  if (msg?.action === "HAUTOMATIQUE_PROBE") {
    let visibleFieldCount = 0;
    try { visibleFieldCount = scanFormFields().length; } catch { /* DOM injoignable */ }
    chrome.runtime.sendMessage({
      action: "HAUTOMATIQUE_FRAME_REPORT",
      nonce: msg.nonce,
      href: location.href,
      isTop: window.top === window,
      hasProfileForm: !!document.querySelector("form#profileForm"),
      visibleFieldCount,
      fileInputCount: querySelectorAllDeep('input[type="file"]').length,
    }).catch(() => { /* SW injoignable : frame simplement non ciblée */ });
    return false;
  }
  if (msg?.action !== "HAUTOMATIQUE_FILL") return false;
  handleFill(msg.text, msg.apiKey, msg.provider, msg.cvFile)
    .then(({ filledCount, redactions, report }) => sendResponse({ ok: true, filledCount, redactions, report }))
    .catch((err) => {
      console.error("[Hautomatique]", err);
      sendResponse({ ok: false, error: err.message, code: err.code || "UNKNOWN" });
    });
  return true; // canal async maintenu ouvert
});

// ============================================================================
// ORCHESTRATION
// ============================================================================
async function handleFill(userText, apiKey, provider, cvFile) {
  // --- Diagnostic frame (aucune donnée sensible : ni texte profil, ni valeurs) ---
  const frameKind = window.top === window ? "principal" : "iframe";
  const hasProfileForm = !!document.querySelector("form#profileForm");
  console.info(`[Hautomatique] handleFill — frame ${frameKind} | ${location.href} | form#profileForm=${hasProfileForm}`);

  if (!userText || !userText.trim()) {
    throw codedError("EMPTY_TEXT", "Aucun texte à analyser : collez votre CV ou vos coordonnées.");
  }
  const aiLabel = provider === "openai" ? "OpenAI" : "Gemini";
  const fields = scanFormFields();
  console.info(`[Hautomatique] scan — ${fields.length} champ(s) visible(s) (frame ${frameKind})`);

  if (fields.length === 0) {
    // Frame sans champ visible : AUCUN appel IA (inutile). Seul un CV joint
    // peut être déposé dans un éventuel <input type="file"> de cette frame.
    if (cvFile?.dataUrl) {
      const n = await fillFileInputs(cvFile);
      if (n > 0) {
        return {
          filledCount: n,
          redactions: [],
          report: { filled: [`cv (fichier) ×${n}`], uncertain: [], ignored: [], manual: [] },
        };
      }
    }
    throw codedError("NO_FIELDS", "Aucun champ de formulaire détecté sur cette page (ou seuls des champs sensibles exclus : mots de passe, paiement).");
  }
  const { mapping, details, redactions } = await callGemini(fields, userText, apiKey, provider);
  const keys = Object.keys(mapping || {});
  // Rapport Étape 6 même en cas d'échec partiel : champs sans match → manuel
  const matchedIds = new Set([...keys, ...(details || []).map((d) => d.field_id)]);
  const manual = fields.map((f) => f.identifier).filter((id) => !matchedIds.has(id));
  const lowIds = (details || []).filter((d) => d.confidence === "low").map((d) => d.field_id);
  if (keys.length === 0) {
    throw codedError("NO_MATCH", `${aiLabel} n'a extrait aucune donnée exploitable de ce texte (les matchs incertains ont été écartés, voir rapport).`);
  }
  const { filled, uncertain, ignored, kept } = await fillFields(mapping, details || []); // async → frappe humaine
  // Fichiers (CV) : remplissage des <input type="file"> si un CV est fourni
  if (cvFile?.dataUrl) {
    const n = await fillFileInputs(cvFile);
    if (n > 0) filled.push(`cv (fichier) ×${n}`);
  }
  console.info(
    `[Hautomatique] remplissage — ${filled.length} rempli(s), ${uncertain.length} à vérifier, ` +
    `${kept.length} conservé(s) (déjà remplis), ${ignored.length} ignoré(s)`
  );
  const report = {
    filled,
    uncertain, // medium → remplis mais à vérifier par l'utilisateur
    kept, // déjà remplis (manuel / passage précédent) → volontairement non écrasés
    ignored: [...new Set([...ignored, ...lowIds])], // low → jamais auto-remplis
    manual, // aucun match → restent vides
  };
  if (filled.length === 0 && uncertain.length === 0) {
    // Relance sans nouveau champ : tout était déjà rempli → succès, zéro écrasement.
    if (kept.length === 0) {
      throw codedError("NO_MATCH", "Aucune correspondance : le texte ne semble lié à aucun champ du formulaire.");
    }
    return { filledCount: 0, redactions, report };
  }
  return { filledCount: filled.length + uncertain.length, redactions, report };
}

// ============================================================================
// ÉTAPE 1 — SCAN DES CHAMPS VISIBLES
// Champs natifs (input/textarea/select) + listes déroulantes custom
// (Workday / ARIA : button[aria-haspopup="listbox"], [role="combobox"],
// [role="listbox"]) → transmises à l'IA avec le type "custom-select".
// ============================================================================

// Déclencheurs de listes custom (Workday, ARIA 1.2 combobox/listbox)
const CUSTOM_TRIGGER_SELECTOR =
  'button[aria-haspopup="listbox"], [aria-haspopup="listbox"], [role="combobox"], [role="listbox"]';
// Options d'un menu custom (Workday : data-automation-id="promptOption")
const CUSTOM_OPTION_SELECTOR = '[role="option"], [data-automation-id="promptOption"]';
// Boutons d'action / navigation : jamais des listes déroulantes
const ACTION_TRIGGER_RE =
  /^(next|suivant|continue|continuer|submit|envoyer|soumettre|back|retour|previous|pr[ée]c[ée]dent|upload|t[ée]l[ée]verser|autofill|remplir|cancel|annuler|save|enregistrer|close|fermer|search|rechercher|menu|edit|modifier|delete|supprimer|add|ajouter|remove|retirer|done|terminer|valider)\b/i;

// --- Shadow DOM (Web Components : SmartRecruiters OneClick / <spl-*> Angular) ---
// Composants d'autocomplétion : la valeur se tape, puis on valide une suggestion.
const AUTOCOMPLETE_SELECTOR =
  'spl-autocomplete, spl-typeahead, [aria-autocomplete], input[role="combobox"][aria-autocomplete]';
// Suggestions d'autocomplétion (listes ARIA ou classes fréquentes)
const SUGGESTION_SELECTOR =
  '[role="option"], [role="listbox"] li, [data-automation-id="promptOption"], ' +
  'spl-dropdown-item, spl-option, .spl-dropdown__item, ' +
  'li[class*="option" i], [class*="dropdown" i] li, [class*="suggestion" i]';

// --- querySelectorAll récursif : traverse document + shadowRoots ouverts ---
function querySelectorAllDeep(selector, root = document) {
  const out = [];
  const visit = (scope) => {
    if (!scope?.querySelectorAll) return;
    scope.querySelectorAll(selector).forEach((el) => out.push(el));
    // Un ShadowRoot n'expose pas ses enfants via querySelectorAll("*") parent :
    // on descend donc explicitement dans chaque hôte à shadowRoot ouvert.
    scope.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) visit(el.shadowRoot);
    });
  };
  visit(root);
  return out;
}

function querySelectorDeep(selector, root = document) {
  return querySelectorAllDeep(selector, root)[0] || null;
}

// --- Hôte Shadow DOM le plus proche / chaîne complète des hôtes ---
function getShadowHost(el) {
  const root = el?.getRootNode?.();
  return root?.host || null;
}

function getShadowHostChain(el) {
  const hosts = [];
  let node = el;
  for (let depth = 0; depth < 12; depth++) {
    const root = node?.getRootNode?.();
    if (!root?.host) break;
    hosts.push(root.host);
    node = root.host;
  }
  return hosts;
}

// `ancestor` contient-il `el` (y compris au travers des frontières Shadow DOM) ?
function isWithin(el, ancestor) {
  let node = el;
  for (let depth = 0; depth < 12 && node; depth++) {
    if (node === ancestor) return true;
    const root = node.getRootNode?.();
    node = root?.host || null;
  }
  return false;
}

// closest() qui remonte aussi la chaîne des hôtes Shadow DOM
function closestDeep(el, selector) {
  let node = el;
  const seen = new Set();
  while (node && !seen.has(node)) {
    seen.add(node);
    const hit = node.closest?.(selector);
    if (hit) return hit;
    const root = node.getRootNode?.();
    node = root?.host || null;
  }
  return null;
}

// Élément réellement saisissable d'un composant : hôte <spl-autocomplete> → input interne
function resolveEditableTarget(el) {
  if (!el) return null;
  const tag = (el.tagName || "").toLowerCase();
  if (["input", "textarea", "select"].includes(tag)) return el;
  if (el.shadowRoot) {
    const inner = querySelectorAllDeep("input, textarea, select", el.shadowRoot);
    return inner.find((n) => isVisible(n) && !n.disabled) || inner[0] || el;
  }
  return el;
}

// --- Champ d'autocomplétion ? (spl-autocomplete / aria-autocomplete) ---
function isAutocompleteField(el) {
  if (!el) return false;
  if (/^(both|list|inline)$/i.test(el.getAttribute?.("aria-autocomplete") || "")) return true;
  for (const host of getShadowHostChain(el)) {
    const tag = (host.tagName || "").toLowerCase();
    if (/autocomplete|typeahead|combobox-element/.test(tag)) return true;
    if (/^(both|list|inline)$/i.test(host.getAttribute?.("aria-autocomplete") || "")) return true;
  }
  return false;
}

// --- Métadonnées d'un champ, avec repli sur la chaîne des hôtes Shadow DOM ---
// (SmartRecruiters : <spl-input label="Prénom" name="firstName">…<input></spl-input>)
function getFieldMeta(el) {
  const hosts = getShadowHostChain(el);
  const pick = (fn) => {
    for (const node of [el, ...hosts]) {
      try {
        const v = fn(node);
        if (v) return String(v);
      } catch { /* nœud sans attribut */ }
    }
    return "";
  };
  const attr = (name) => pick((n) => n.getAttribute?.(name));
  return {
    id: pick((n) => n.id),
    name: pick((n) => n.name || n.getAttribute?.("name")
      || n.getAttribute?.("formcontrolname") || n.getAttribute?.("data-automation-id")),
    placeholder: attr("placeholder"),
    ariaLabel: attr("aria-label"),
    autocomplete: attr("autocomplete"),
    hostTag: (hosts[0]?.tagName || "").toLowerCase(),
    isShadow: hosts.length > 0,
  };
}

function scanFormFields() {
  // Shadow DOM compris : SmartRecruiters OneClick encapsule ses <spl-input>,
  // <spl-textarea> et <spl-autocomplete> dans des shadowRoots ouverts.
  const nodes = querySelectorAllDeep("input, textarea, select");
  const fields = [];
  const usedIdentifiers = new Set();

  const makeIdentifier = (el, index, label = getLabelText(el), meta = getFieldMeta(el)) => {
    let identifier = meta.id || meta.name || meta.placeholder || slugify(label) || `field_${index}`;
    identifier = slugify(identifier) || `field_${index}`;
    let unique = identifier, n = 2;
    while (usedIdentifiers.has(unique)) unique = `${identifier}_${n++}`;
    usedIdentifiers.add(unique);
    return unique;
  };

  // --- 1re passe : champs natifs (document + Shadow DOM) ---
  nodes.forEach((el, index) => {
    if (!isVisible(el) || el.disabled || el.readOnly) return;
    const type = (el.type || el.tagName).toLowerCase();
    if (["hidden", "submit", "button", "reset", "image", "file"].includes(type)) return;
    // --- documents/workflow.md §6 + agent.md §3 : champs sensibles exclus par défaut ---
    // Mots de passe, secrets, paiement/CB, IBAN, sécu → jamais scannés ni envoyés à l'IA.
    if (isSensitiveField(el, type)) return;
    // Captcha (#h-captcha, reCAPTCHA, Turnstile) → jamais rempli automatiquement
    if (isCaptchaField(el)) return;
    // Un input « combobox » / d'autocomplétion relève des listes custom (2e passe)
    if (isCustomSelectTrigger(el) || isAutocompleteField(el)) return;

    const label = getLabelText(el);
    const meta = getFieldMeta(el);
    const unique = makeIdentifier(el, index, label, meta);
    const field = {
      identifier: unique,
      tag: el.tagName.toLowerCase(),
      type,
      id: meta.id,
      name: meta.name,
      placeholder: meta.placeholder,
      label, // label de l'hôte <spl-input label="Prénom"> pris en compte
      autocomplete: meta.autocomplete,
    };
    if (el.tagName === "SELECT") {
      // On envoie texte + valeur pour aider Gemini, mais on lui demande le libellé
      field.options = [...el.options]
        .map((o) => ({ text: o.text.trim(), value: o.value }))
        .filter((o) => o.text || o.value);
    }
    if (["checkbox", "radio"].includes(type)) {
      field.value = el.value || "on";
      field.optionLabel = getLabelText(el); // libellé visible du choix ("Homme", "Python"...)
    }
    el.dataset.hautomatiqueId = unique;
    fields.push(field);
  });

  // --- 2e passe : listes custom (Workday / ARIA) + autocomplétion (spl-*), ---
  // --- Shadow DOM compris. On préfère le contrôle interne d'un Web        ---
  // --- Component à son hôte (sinon .value n'existe pas sur l'hôte).       ---
  const addedTriggers = [];
  const rankTarget = (el) => {
    const tag = (el.tagName || "").toLowerCase();
    return ["input", "textarea", "select"].includes(tag) ? 0 : 1;
  };
  const candidates = querySelectorAllDeep(`${CUSTOM_TRIGGER_SELECTOR}, ${AUTOCOMPLETE_SELECTOR}`)
    .sort((a, b) => rankTarget(a) - rankTarget(b));

  for (const candidate of candidates) {
    const target = resolveEditableTarget(candidate);
    if (!target) continue;
    if (!isCustomSelectTrigger(target) && !isAutocompleteField(target)) continue;
    if (target.dataset.hautomatiqueId) continue; // déjà scanné
    if (!isVisible(target) || target.disabled || target.readOnly) continue;
    if (target.getAttribute("aria-disabled") === "true") continue;
    if (candidate !== target && candidate.getAttribute("aria-disabled") === "true") continue;
    if (isActionTrigger(candidate) || isActionTrigger(target)) continue; // Next, Submit, Back…
    if (closestDeep(target, CUSTOM_OPTION_SELECTOR)) continue; // une option n'est pas un déclencheur
    // Déclencheur déjà couvert (même cible ou hôte/contrôle interne)
    if (addedTriggers.some((t) => t === target || isWithin(target, t) || isWithin(t, target))) continue;
    // Conteneur d'un champ déjà scanné (y compris dans son shadowRoot)
    if (querySelectorDeep("[data-hautomatique-id]", target)) continue;
    // Un listbox déjà déployé (contient des options) est un menu, pas un déclencheur
    if (target.getAttribute("role") === "listbox" && querySelectorDeep(CUSTOM_OPTION_SELECTOR, target)) continue;

    addedTriggers.push(target);
    const label = getLabelText(target);
    const meta = getFieldMeta(target);
    const unique = makeIdentifier(target, nodes.length + addedTriggers.length, label, meta);
    target.dataset.hautomatiqueId = unique;
    target.dataset.hautomatiqueType = "custom-select";
    fields.push({
      identifier: unique,
      tag: target.tagName.toLowerCase(),
      type: "custom-select",
      id: meta.id,
      name: meta.name,
      placeholder: meta.placeholder,
      label,
      autocomplete: meta.autocomplete,
      triggerText: getTriggerText(target), // valeur/placeholder affiché ("Sélectionner", "France"…)
    });
  }

  return fields;
}

// --- Déclencheur de liste custom ? (Workday, ARIA combobox/listbox) ---
// Un <input role="combobox"> simple (datalist) reste un champ texte : on ne le
// traite en liste que si un popup listbox est explicitement annoncé.
function isCustomSelectTrigger(el) {
  if (el.dataset?.hautomatiqueType === "custom-select") return true;
  if (!el.matches?.(CUSTOM_TRIGGER_SELECTOR)) return false;
  if (el.tagName === "INPUT") {
    return /^(listbox|true|menu)$/i.test(el.getAttribute("aria-haspopup") || "");
  }
  return true;
}

// --- Bouton d'action/navigation ? (exclu des listes custom) ---
function isActionTrigger(el) {
  const text = [
    el.getAttribute("aria-label"),
    el.getAttribute("title"),
    el.getAttribute("data-automation-id"),
    el.innerText,
  ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return !!text && ACTION_TRIGGER_RE.test(text);
}

// --- Texte affiché par le déclencheur (valeur courante ou placeholder) ---
function getTriggerText(el) {
  const direct = String(el.innerText || el.textContent || "")
    .replace(/\s+/g, " ").trim();
  if (direct) return direct.slice(0, 120);
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const value = String(el.value || "").trim();
    if (value) return value.slice(0, 120);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return placeholder.slice(0, 120);
  }
  const aria = el.getAttribute("aria-label");
  return String(aria || "").replace(/\s+/g, " ").trim().slice(0, 120);
}

// --- Visibilité compatible Shadow DOM ---
// offsetParent est null/trompeur pour les Web Components (position:fixed, hôte
// sans boîte) : on se fie à getBoundingClientRect + getClientRects, puis on
// vérifie les styles du champ ET de toute la chaîne d'hôtes shadow.
function isVisible(el) {
  if (!el || el.isConnected === false) return false;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  if (style.opacity !== "" && Number(style.opacity) === 0) return false;

  const rect = el.getBoundingClientRect();
  const hasBox = rect.width > 0 || rect.height > 0 || (el.getClientRects?.().length || 0) > 0;
  if (!hasBox) return false;

  // Un hôte display:none / visibility:hidden masque tout son arbre shadow.
  for (const host of getShadowHostChain(el)) {
    const hostStyle = getComputedStyle(host);
    if (hostStyle.display === "none" || hostStyle.visibility === "hidden"
      || hostStyle.visibility === "collapse") return false;
    if (hostStyle.opacity !== "" && Number(hostStyle.opacity) === 0) return false;
  }
  return true;
}

// --- Filtre sécurité (documents/workflow.md §6, agent.md §3) ---
// Exclut par défaut : passwords, secrets/token, cartes (cc-*), CVC, IBAN, sécu.
// L'agent ne doit jamais recevoir ces données sauf fonctionnalité dédiée autorisée.
function isSensitiveField(el, type) {
  if (type === "password") return true;
  const auto = (el.getAttribute("autocomplete") || "").toLowerCase();
  // Tokens d'autocomplete sensibles : current/new-password, cc-*, etc.
  if (/(password|cc-number|cc-exp|cc-csc|cc-cvv|cc-name|card|cvv|cvc)/.test(auto)) return true;
  const parts = [el.id, el.name, el.placeholder, el.getAttribute("aria-label")];
  for (const host of getShadowHostChain(el)) {
    parts.push(host.id, host.getAttribute("name"), host.getAttribute("label"),
      host.getAttribute("placeholder"), host.getAttribute("aria-label"),
      host.getAttribute("autocomplete"), host.getAttribute("class"));
  }
  const hay = parts.filter(Boolean).join(" ").toLowerCase();
  if (/(motdepasse|mot-de-passe|password|passwd|pwd|secret|token|api-?key|cvv|cvc|cardnumber|carte-?bancaire|num-?carte|iban|s[eé]cu|nir|cryptogramme)/.test(hay)) return true;
  return false;
}

// --- Captcha : #h-captcha, .h-captcha, g-recaptcha, cf-turnstile ---
// Jamais scanné, jamais envoyé à l'IA, jamais rempli automatiquement.
function isCaptchaField(el) {
  const parts = [el.id, el.name, el.getAttribute("class")];
  for (const host of getShadowHostChain(el)) {
    parts.push(host.id, host.getAttribute("name"), host.getAttribute("class"));
  }
  const hay = parts.filter(Boolean).join(" ").toLowerCase();
  if (/captcha|recaptcha|turnstile/.test(hay)) return true;
  return !!closestDeep(
    el,
    '[id*="captcha" i], [class*="captcha" i], [id*="recaptcha" i], [class*="recaptcha" i], .cf-turnstile'
  );
}

// --- Normalisation date (workflow Étape 5 : conversion vers le format attendu) ---
// <input type="date"> exige AAAA-MM-JJ. Convertit JJ/MM/AAAA, JJ-MM-AAAA, JJ.MM.AAAA, etc.
function normalizeDateForInput(value) {
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; // déjà OK
  let m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})(?:\D.*)?$/);
  if (m) {
    const [, d, mo, y] = m;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  m = s.match(/(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
  if (m) {
    const [, y, mo, d] = m;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  return s; // format libre (ex: "15 avril 1992") : laisser tel quel, l'utilisateur vérifiera
}

function cleanLabel(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 120);
}

// --- Libellé d'un champ : <label> local, puis hôte Shadow DOM ---
// SmartRecruiters : <spl-input label="Prénom"> → le label est porté par l'hôte,
// pas par l'<input> interne du shadowRoot.
function getLabelText(el) {
  const root = el.getRootNode?.() || document;
  if (el.id) {
    const label = root.querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
    const text = cleanLabel(label?.innerText);
    if (text) return text;
  }
  const wrappingLabel = el.closest?.("label");
  if (wrappingLabel) {
    const clone = wrappingLabel.cloneNode(true);
    clone.querySelectorAll("input,select,textarea").forEach((n) => n.remove());
    const text = cleanLabel(clone.innerText);
    if (text) return text;
  }

  // --- Hôtes Shadow DOM : attribut label, label associé à l'id, aria-label, ---
  // --- puis <label> interne au shadowRoot du composant.                    ---
  for (const host of getShadowHostChain(el)) {
    const attrLabel = cleanLabel(host.getAttribute?.("label"));
    if (attrLabel) return attrLabel;
    if (host.id) {
      const hostRoot = host.getRootNode?.() || document;
      const label = hostRoot.querySelector?.(`label[for="${CSS.escape(host.id)}"]`);
      const text = cleanLabel(label?.innerText);
      if (text) return text;
    }
    const hostAria = cleanLabel(host.getAttribute?.("aria-label"));
    if (hostAria) return hostAria;
    // <label> qui enveloppe directement l'hôte (light DOM)
    const hostWrap = host.closest?.("label");
    if (hostWrap) {
      const clone = hostWrap.cloneNode(true);
      clone.querySelectorAll("input,select,textarea").forEach((n) => n.remove());
      const text = cleanLabel(clone.innerText);
      if (text) return text;
    }
    const innerLabel = cleanLabel(host.shadowRoot?.querySelector?.("label")?.innerText);
    if (innerLabel) return innerLabel;
  }

  const aria = cleanLabel(el.getAttribute?.("aria-label"));
  if (aria) return aria;
  const parentText = el.parentElement?.innerText?.trim().split("\n")[0];
  if (parentText && parentText.length < 80 && parentText.length > 1) return cleanLabel(parentText);
  return "";
}

function slugify(s) {
  return (s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
    .slice(0, 60);
}

// ============================================================================
// ÉTAPE 2 — DÉLÉGATION AU BACKGROUND (contournement CSP)
// Le content script ne fait plus de fetch direct : il transmet le scan via
// chrome.runtime.sendMessage({action:"FETCH_GEMINI", ...}). Le Service Worker
// (contexte extension, insensible à la CSP du site) appelle l'IA (Gemini/OpenAI)
// puis renvoie { ok:true, mapping } ou { ok:false, error, code }.
// ============================================================================
async function callGemini(fields, userText, apiKey, provider) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      action: "FETCH_GEMINI",
      fields,
      text: userText,
      apiKey,
      provider: provider === "openai" ? "openai" : "gemini",
    });
  } catch (e) {
    // Service Worker endormi / extension rechargée : message sans réponse
    throw codedError("NETWORK", "Service Worker injoignable. Rechargez l'extension dans chrome://extensions.");
  }
  if (!res) {
    throw codedError("NETWORK", "Aucune réponse du Service Worker. Rechargez l'extension.");
  }
  if (!res.ok) {
    // Propage le code métier du background (400, 401, 429...) tel quel au popup
    throw codedError(res.code || "GEMINI_ERROR", res.error || "Erreur IA inconnue.");
  }
  // Transmet aussi les masquages vie privée + les détails de confiance (agent.md §6-7)
  return { mapping: res.mapping, details: res.details || [], redactions: res.redactions || [] };
}

// ============================================================================
// ÉTAPE 3 — REMPLISSAGE (async : frappe humaine pour textes, sémantique select/radio)
// ============================================================================
async function fillFields(mapping, details = []) {
  // Drapeau de remplissage : les pages (ex: sandbox QA) peuvent détecter
  // une injection asynchrone en cours via document.documentElement.dataset.hautomatiqueBusy
  // et différer leur lecture synchrone (submit) le temps que la frappe se termine.
  document.documentElement.dataset.hautomatiqueBusy = "true";
  const confById = new Map(details.map((d) => [d.field_id, d.confidence || "medium"]));
  const filled = [], uncertain = [], ignored = [], kept = [];
  let rescanned = false; // React/Vue a pu re-rendre le DOM entre le scan et le remplissage
  const findField = (identifier) =>
    querySelectorDeep(`[data-hautomatique-id="${CSS.escape(identifier)}"]`);
  try {
  for (const [identifier, value] of Object.entries(mapping)) {
    let el = findField(identifier);
    if (!el && !rescanned) {
      // Les nœuds tagués ont été remplacés (re-rendu) : on re-scance une fois
      // pour re-taguer le DOM, puis on retente le ciblage par data-hautomatique-id.
      rescanned = true;
      console.info("[Hautomatique] DOM re-rendu détecté → nouveau scan avant ciblage");
      scanFormFields();
      el = findField(identifier);
    }
    if (!el || value === null || value === undefined || value === "") { ignored.push(identifier); continue; }
    // Ciblage : on refuse un champ devenu invisible / désactivé / lecture seule
    if (el.disabled || el.readOnly || !isVisible(el)) { ignored.push(identifier); continue; }
    // Sécurité : low déjà filtré côté background, mais on refuse ici aussi par principe
    if (confById.get(identifier) === "low") { ignored.push(identifier); continue; }
    // --- Relance (ex : champs dynamiques iCIMS après choix d'un pays) : ne ---
    // --- jamais écraser une valeur déjà présente (manuelle ou 1er passage). ---
    const type = (el.dataset.hautomatiqueType || el.type || "").toLowerCase();
    if (isAlreadyFilled(el, type)) { kept.push(identifier); continue; }
    try {
      const tag = el.tagName.toLowerCase();
      let ok = false;

      if (type === "custom-select") {
        // Autocomplétion (spl-autocomplete / aria-autocomplete) : saisie puis
        // validation d'une suggestion. Sinon liste custom (Workday / ARIA).
        ok = isAutocompleteField(el)
          ? await fillAutocomplete(el, value)
          : await fillCustomSelect(el, value);
        if (ok) flashField(el);
      } else if (tag === "select") {
        ok = selectBestOption(el, value);
        // Délai : la sélection peut déclencher l'affichage d'un autre champ (cascading)
        // ou d'un autre frame ; on laisse le DOM se mettre à jour avant de continuer.
        if (ok) await sleep(500);
      } else if (type === "radio") {
        ok = checkBestRadio(el, value);
      } else if (type === "checkbox") {
        ok = applyCheckbox(el, identifier, value);
      } else if (type === "date") {
        // Workflow Étape 5 : conversion vers AAAA-MM-JJ avant insertion
        await typeLikeHuman(el, normalizeDateForInput(value));
        ok = true;
        flashField(el);
      } else {
        // Texte : frappe humaine simulée (await → séquentiel, plus crédible anti-bot)
        await typeLikeHuman(el, String(value));
        ok = true;
        flashField(el);
      }
      if (!ok) { ignored.push(identifier); continue; }
      if (confById.get(identifier) === "medium") uncertain.push(identifier);
      else filled.push(identifier);
    } catch (e) {
      console.warn(`[Hautomatique] champ "${identifier}" ignoré :`, e);
      ignored.push(identifier);
    }
  }
  } finally {
    delete document.documentElement.dataset.hautomatiqueBusy;
  }
  return { filled, uncertain, ignored, kept };
}

// --- Un champ a-t-il DÉJÀ une valeur ? (saisie manuelle ou remplissage précédent) ---
// Objectif : une relance (2e clic après apparition de champs dynamiques sur
// iCIMS, Workday…) ne doit PAS écraser l'existant ni rejouer les événements
// change (qui peuvent recharger les champs dépendants). Seuls les champs
// encore vides — les nouveaux — sont remplis.
function isAlreadyFilled(el, type) {
  if (type === "custom-select") {
    // Bouton/div : valeur affichée ; input combobox : .value
    const shown = el.tagName === "INPUT" ? String(el.value || "") : getTriggerText(el);
    return !!shown.trim() && !looksLikePlaceholderOption(shown);
  }
  if (type === "radio") {
    // Groupe : dès qu'un choix est coché (manuel ou 1er passage), on conserve.
    const group = el.name
      ? querySelectorAllDeep(`input[type="radio"][name="${CSS.escape(el.name)}"]`)
      : [el];
    return [...group].some((r) => r.checked);
  }
  if (type === "checkbox") {
    // Ajout seul : applyCheckbox ne décoche jamais → rejouer est sûr, et les
    // nouvelles cases du groupe (options dynamiques) doivent pouvoir être cochées.
    return false;
  }
  if (el.tagName === "SELECT") {
    const selected = [...(el.selectedOptions || [])];
    if (el.multiple) return selected.length > 0; // multi : toute sélection conservée
    if (!String(el.value ?? "").trim()) return false; // rien de choisi
    return !looksLikePlaceholderOption(selected[0]?.text || "");
  }
  // input texte / email / tel / date / number… + textarea
  return String(el.value ?? "").trim() !== "";
}

// Libellé d'option « invite » : « Sélectionnez… », « Veuillez choisir… », vide…
function looksLikePlaceholderOption(text) {
  const t = norm(text);
  return !t || /^(?:please |veuillez )?(?:select|choose|choisir|choisissez|selectionner|selectionnez|aucun|none)\b/.test(t);
}

// Normalisation agressive : "France (FR - 01)" → "france fr 01"
function norm(s) {
  return (s ?? "")
    .toString().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

// Dictionnaire d'équivalences métier (étendable). Clé = forme canonique normalisée.
const ALIASES = {
  // Pays
  "france": ["fr", "fra", "france 01", "french", "republique francaise"],
  "belgique": ["be", "bel", "belgium"],
  "etats unis d amerique": ["us", "usa", "etats unis", "america", "united states"],
  "canada": ["ca", "can"],
  "allemagne": ["de", "deutschland", "germany", "ger"],
  // Genre
  "homme": ["h", "m", "male", "man", "masculin", "monsieur", "mr"],
  "femme": ["f", "female", "woman", "feminin", "madame", "mme", "ms"],
  "autre": ["x", "autre", "ne se prononce pas", "non binaire", "other"],
  // Études
  "baccalaureat": ["bac"],
  "bac 2 bts dut": ["bac2", "bac 2", "bts", "dut"],
  "bac 3 licence": ["bac3", "bac 3", "licence"],
  "bac 5 master ingenieur": ["bac5", "bac 5", "master", "ingenieur", "bac 8"],
  "doctorat phd": ["phd", "doctorat", "doc"],
  // Contrat
  "cdi temps plein": ["cdi", "temps plein", "full time"],
  "cdd": ["cdd", "fixed term"],
  "freelance independant": ["freelance", "independant", "independent", "contractor"],
  "stage": ["stage", "internship", "intern"],
};

// Toutes les formes canoniques + variantes connues pour une valeur
function expandForms(s) {
  const n = norm(s);
  const out = new Set([n]);
  for (const [canon, variants] of Object.entries(ALIASES)) {
    if (n === canon || variants.includes(n)) {
      out.add(canon);
      variants.forEach((v) => out.add(v));
    }
  }
  return [...out];
}

// Distance de Levenshtein → similarité 0..1 (tolère fautes de frappe)
function similarity(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > Math.max(m, n) * 0.5) {
    // Trop éloignés en longueur → teste quand même l'inclusion
    return a.includes(b) || b.includes(a) ? 0.65 : 0;
  }
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return 1 - dp[m][n] / Math.max(m, n);
}

// Score 0..100 entre la valeur voulue et un candidat (texte ou value d'option)
function scoreCandidate(wanted, candidate) {
  const wForms = expandForms(wanted);
  const cForms = expandForms(candidate);
  let best = 0;
  for (const w of wForms) {
    for (const c of cForms) {
      if (w === c) return 100;                       // égalité (ou via alias)
      if (w && c && (c.includes(w) || w.includes(c))) best = Math.max(best, 78);
      const sim = similarity(w, c);
      if (sim >= 0.72) best = Math.max(best, Math.round(sim * 80)); // flou
      // Chevauchement de tokens ("france fr" vs "france") : Jaccard
      const wt = new Set(w.split(" ")), ct = new Set(c.split(" "));
      const inter = [...wt].filter((t) => ct.has(t)).length;
      const union = new Set([...wt, ...ct]).size;
      if (union && inter / union >= 0.5) best = Math.max(best, 70);
    }
  }
  return best;
}

// --- <select> : choisit la meilleure option (texte OU valeur), seuil 55/100 ---
// Gère aussi les <select multiple> : sélectionne toutes les valeurs correspondantes.
function selectBestOption(selectEl, wanted) {
  const targets = Array.isArray(wanted) ? wanted : [wanted];

  if (selectEl.multiple) {
    // Réinitialise la sélection pour éviter de garder des valeurs parasites
    for (const opt of selectEl.options) opt.selected = false;
    let any = false;
    for (const t of targets) {
      let bestOpt = null, bestScore = 0;
      for (const opt of selectEl.options) {
        if (opt.selected) continue; // évite de réutiliser une option déjà prise
        const s = Math.max(scoreCandidate(t, opt.text), scoreCandidate(t, opt.value));
        if (s > bestScore) { bestScore = s; bestOpt = opt; }
      }
      if (bestOpt && bestScore >= 55) {
        bestOpt.selected = true;
        any = true;
      }
    }
    if (any) {
      selectEl.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      selectEl.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      flashField(selectEl);
      return true;
    }
    return false;
  }

  // Select simple : on ne garde que la meilleure correspondance
  const target = targets[0];
  let bestOpt = null, bestScore = 0;
  for (const opt of selectEl.options) {
    const s = Math.max(scoreCandidate(target, opt.text), scoreCandidate(target, opt.value));
    if (s > bestScore) { bestScore = s; bestOpt = opt; }
  }
  if (bestOpt && bestScore >= 55) {
    selectEl.value = bestOpt.value;
    selectEl.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    selectEl.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    flashField(selectEl);
    return true;
  }
  return false;
}

// ============================================================================
// 3A bis. LISTES DÉROULANTES CUSTOM (Workday / ARIA combobox-listbox)
// Ouvre le déclencheur (mousedown + click), attend le rendu asynchrone des
// options, choisit la meilleure correspondance (sous-menus 2 niveaux comme
// "Job Board" → "LinkedIn" compris) ou referme avec Échap si aucun match
// fiable n'est trouvé (le champ reste alors au manuel, jamais forcé).
// ============================================================================

// Options actuellement visibles (menu ouvert) — Shadow DOM compris
function getVisibleOptions() {
  return querySelectorAllDeep(CUSTOM_OPTION_SELECTOR).filter(
    (opt) => isVisible(opt) && opt.getAttribute("aria-disabled") !== "true"
  );
}

function optionText(opt) {
  return String(opt.innerText || opt.textContent || opt.getAttribute("aria-label") || "")
    .replace(/\s+/g, " ").trim();
}

// Attend l'apparition de nouvelles options (le menu custom est rendu en async)
async function waitForOptions(previousCount, timeout = 1200) {
  const start = Date.now();
  let opts = getVisibleOptions();
  while (opts.length <= previousCount && Date.now() - start < timeout) {
    await sleep(50);
    opts = getVisibleOptions();
  }
  return opts;
}

// Ferme le menu s'il est encore ouvert (Échap ciblé, sans toucher au reste de la page)
function closeCustomMenu(trigger) {
  const open = getVisibleOptions().length > 0 || trigger.getAttribute("aria-expanded") === "true";
  if (!open) return;
  const target = trigger || document.activeElement || document.body;
  const init = {
    key: "Escape", code: "Escape", keyCode: 27, which: 27,
    bubbles: true, cancelable: true, composed: true, // traverse le Shadow DOM
  };
  target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
}

// Clic « réaliste » : mousedown + mouseup + click (Workday écoute mousedown)
function nativeClick(el) {
  el.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  const init = { bubbles: true, cancelable: true, composed: true, view: window };
  el.dispatchEvent(new MouseEvent("mousedown", init));
  el.dispatchEvent(new MouseEvent("mouseup", init));
  el.click();
}

// Meilleure option pour `wanted` (score 0..100, même moteur que <select>)
function bestOption(options, wanted, exclude = new Set()) {
  const targets = Array.isArray(wanted) ? wanted : [wanted];
  let best = null, score = 0;
  for (const opt of options) {
    if (exclude.has(opt)) continue;
    const text = optionText(opt);
    if (!text) continue;
    const s = Math.max(...targets.map((t) => scoreCandidate(t, text)));
    if (s > score) { score = s; best = opt; }
  }
  return { opt: best, score };
}

// L'option parente semble-t-elle ouvrir un sous-menu ? (chevron / aria-haspopup)
function looksExpandable(opt) {
  return !!opt.getAttribute("aria-haspopup")
    || opt.getAttribute("aria-expanded") === "false"
    || !!opt.querySelector('svg, [class*="chevron" i], [class*="arrow" i], [class*="caret" i]');
}

// Ouvre la liste, choisit la meilleure option, referme si nécessaire.
// Retourne true si une option a été cliquée.
async function fillCustomSelect(trigger, value) {
  const alreadyOpen = trigger.getAttribute("aria-expanded") === "true" && getVisibleOptions().length > 0;
  const before = getVisibleOptions().length;

  if (!alreadyOpen) {
    trigger.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    trigger.focus?.();
    nativeClick(trigger); // mousedown + mouseup + click
  }

  const options = await waitForOptions(before);
  if (options.length === 0) {
    closeCustomMenu(trigger); // aucun rendu d'options → on ne laisse pas le menu ouvert
    return false;
  }

  // 1) Correspondance directe au 1er niveau (ex : "France", "LinkedIn")
  const direct = bestOption(options, value);
  if (direct.opt && direct.score >= 55) {
    nativeClick(direct.opt);
    await sleep(150);
    closeCustomMenu(trigger);
    return true;
  }

  // 2) Sous-menus à 2 niveaux (ex : "Job Board" → "LinkedIn")
  //    Survole d'abord (les menus ARIA cascadent souvent au hover) ; clic en
  //    repli uniquement sur les options qui annoncent un sous-menu.
  const level1 = options;
  const candidates = level1
    .map((opt) => ({ opt, score: bestOption([opt], value).score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((c) => c.opt);
  const hoverInit = { bubbles: true, cancelable: true, view: window };

  for (const parent of candidates) {
    parent.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    parent.dispatchEvent(new MouseEvent("mouseover", hoverInit));
    parent.dispatchEvent(new MouseEvent("mouseenter", hoverInit));
    parent.dispatchEvent(new MouseEvent("mousemove", hoverInit));

    let all = await waitForOptions(level1.length, 350);
    if (!all.some((o) => !level1.includes(o)) && looksExpandable(parent)) {
      nativeClick(parent); // certains sous-menus ne s'ouvrent qu'au clic
      all = await waitForOptions(level1.length, 600);
    }
    const fresh = all.filter((o) => !level1.includes(o));
    if (fresh.length === 0) continue;

    const child = bestOption(fresh, value);
    if (child.opt && child.score >= 55) {
      nativeClick(child.opt);
      await sleep(150);
      closeCustomMenu(trigger);
      return true;
    }
  }

  // 3) Aucun match fiable → on referme proprement (champ laissé au manuel)
  closeCustomMenu(trigger);
  return false;
}

// ============================================================================
// 3A ter. AUTOCOMPLÉTION (SmartRecruiters <spl-autocomplete> / aria-autocomplete)
// La valeur doit être TAPÉE (Angular écoute input/keyup) puis validée par un
// clic sur une suggestion — sinon le formulaire reste invalide même si le
// texte est visible. Les suggestions peuvent vivre dans le shadowRoot de
// l'hôte (Web Component) ou dans le document (dropdown portail).
// ============================================================================

// Racines à inspecter : racine du champ, hôtes/shadowRoots, puis document.
function getSuggestionScopes(el) {
  const scopes = new Set();
  const add = (scope) => { if (scope?.querySelectorAll) scopes.add(scope); };
  add(el.getRootNode?.());
  for (const host of getShadowHostChain(el)) {
    add(host);
    add(host.shadowRoot);
    add(host.getRootNode?.());
  }
  add(document);
  return [...scopes];
}

// Suggestions visibles, hors navigation/menus globaux du site.
function getVisibleSuggestions(el) {
  const found = new Set();
  for (const scope of getSuggestionScopes(el)) {
    let nodes = [];
    try { nodes = querySelectorAllDeep(SUGGESTION_SELECTOR, scope); } catch { /* racine inaccessible */ }
    for (const node of nodes) {
      if (node === el || found.has(node)) continue;
      if (!isVisible(node)) continue;
      if (node.getAttribute?.("aria-disabled") === "true") continue;
      if (!isLikelySuggestion(node)) continue;
      found.add(node);
    }
  }
  return [...found];
}

// Une option de nav/header n'est pas une suggestion d'autocomplétion.
function isLikelySuggestion(opt) {
  // Signal fort : option ARIA / composant de liste déroulante
  if (opt.matches?.('[role="option"], spl-dropdown-item, spl-option')) return true;
  // Sinon il faut un conteneur de type dropdown, hors navigation du site
  if (closestDeep(opt, 'nav, header, [role="navigation"]')) return false;
  return !!closestDeep(
    opt,
    '[role="listbox"], [class*="dropdown" i], [class*="autocomplete" i], [class*="suggestion" i], [class*="typeahead" i]'
  );
}

// Attend le rendu asynchrone de la liste de suggestions
async function waitForSuggestions(previousCount, el, timeout = 900) {
  const start = Date.now();
  let opts = getVisibleSuggestions(el);
  while (opts.length <= previousCount && Date.now() - start < timeout) {
    await sleep(60);
    opts = getVisibleSuggestions(el);
  }
  return opts;
}

// Tape la valeur, sélectionne la meilleure suggestion, puis valide (change+blur).
async function fillAutocomplete(input, value) {
  const text = String(value);
  const before = getVisibleSuggestions(input).length;

  input.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  input.focus?.();
  input.dispatchEvent(new FocusEvent("focus", { bubbles: true, composed: true }));

  // commit:false → on garde la liste ouverte pendant la recherche de suggestion
  await typeLikeHuman(input, text, { commit: false });

  const suggestions = await waitForSuggestions(before, input);
  const match = bestOption(suggestions, text);
  let picked = false;
  if (match.opt && match.score >= 55) {
    nativeClick(match.opt);
    picked = true;
    await sleep(180);
  }

  // Validation finale : events composés → Angular reçoit change/blur
  // (le typing a déjà émis les input ; inutile d'en rajouter après sélection).
  input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  input.dispatchEvent(new FocusEvent("blur", { bubbles: true, composed: true }));
  input.blur?.(); // ferme visuellement la liste (le composant écoute aussi blur)
  await sleep(120);

  // Le texte saisi suffit souvent ; le clic sur suggestion est un bonus.
  return picked || String(input.value || "").trim() !== "";
}

// --- Radios : coche le meilleur bouton du GROUPE (même name), seuil 55/100 ---
function checkBestRadio(el, wanted) {
  const target = Array.isArray(wanted) ? wanted[0] : wanted;
  // Groupe = tous les radios partageant le même name (sinon l'élément seul)
  const group = el.name
    ? [...querySelectorAllDeep(`input[type="radio"][name="${CSS.escape(el.name)}"]`)]
    : [el];
  let best = null, bestScore = 0;
  for (const r of group) {
    // Indices : value, label visible, aria-label, id/name
    const signals = [r.value, getLabelText(r), r.getAttribute("aria-label") || "", r.id];
    const s = Math.max(...signals.map((sig) => scoreCandidate(target, sig || "")));
    if (s > bestScore) { bestScore = s; best = r; }
  }
  if (best && bestScore >= 55) {
    if (best.checked) return true; // déjà choisi (1er passage / manuel) → pas de re-event
    best.checked = true;
    best.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    best.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    best.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })); // validateurs click
    flashField(best);
    return true;
  }
  return false;
}

// --- Checkbox : gère valeur unique OU tableau (ex: skills: ["Python","SQL"]) ---
function applyCheckbox(el, identifier, value) {
  const values = Array.isArray(value) ? value : String(value).split(/[,;|]/);
  // Groupe de checkboxes partageant le même name (ex: name="skills")
  const group = el.name
    ? [...querySelectorAllDeep(`input[type="checkbox"][name="${CSS.escape(el.name)}"]`)]
    : [el];
  let hit = false;

  if (group.length > 1) {
    // Multi-choix : coche chaque case dont le score dépasse le seuil pour l'une des valeurs
    for (const box of group) {
      const signals = [box.value, getLabelText(box)];
      const s = Math.max(...values.flatMap((v) =>
        signals.map((sig) => scoreCandidate(v, sig || ""))));
      // Booléen simple ("true") + une seule case → coche directement
      const boolTrue = values.length === 1 && ["true", "on", "yes", "oui", "1"]
        .includes(norm(values[0])) && box.dataset.hautomatiqueId === identifier;
      if (s >= 55 || boolTrue) {
        // Déjà cochée (1er passage / choix manuel) → on ne rejoue pas les
        // événements change, qui peuvent recharger des champs dépendants.
        if (box.checked) { hit = true; continue; }
        box.checked = true;
        box.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        box.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        flashField(box);
        hit = true;
      }
    }
    return hit;
  }
  // Case isolée (ex: "J'accepte les CGU") — on ne fait que cocher, jamais décocher
  const truthy = ["true", "on", "yes", "oui", "1", el.value.toLowerCase()];
  const shouldCheck = truthy.includes(norm(values[0])) || scoreCandidate(values[0], el.value) >= 55
    || scoreCandidate(values[0], getLabelText(el)) >= 55;
  if (!shouldCheck) return false;
  if (el.checked) return true; // déjà cochée : rien à rejouer
  el.checked = true;
  el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  flashField(el);
  return true;
}

// ---------------------------------------------------------------------------
// 3B. FRAPPE HUMAINE SIMULÉE (anti-bot : Workday, Greenhouse, Lever...)
// Frappe caractère par caractère avec délais aléatoires + vrais key events,
// au lieu d'un el.value = "..." d'un coup (détecté comme bot).
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function setNativeValue(el, value) {
  const tag = (el.tagName || "").toUpperCase();
  const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype
    : tag === "INPUT" ? HTMLInputElement.prototype : null;
  const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value); // setter natif → Angular/React voient le changement
  else if ("value" in el) el.value = value;
}

function fireKey(el, type, key) {
  el.dispatchEvent(new KeyboardEvent(type, {
    key, bubbles: true, cancelable: true, composed: true,
    charCode: key.charCodeAt(0) || 0, keyCode: key.charCodeAt(0) || 0,
  }));
}

// Tape la valeur caractère par caractère. `commit:false` laisse la liste de
// suggestions ouverte (autocomplétion) : change/blur sont alors gérés par l'appelant.
async function typeLikeHuman(el, text, { commit = true } = {}) {
  el.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  el.focus?.();
  el.dispatchEvent(new FocusEvent("focus", { bubbles: true, composed: true }));

  // Vide le champ comme un humain (Ctrl+A + Backspace)
  setNativeValue(el, "");
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));

  let current = "";
  for (const char of text) {
    fireKey(el, "keydown", char);
    // Saisie via execCommand (traverse les handlers React) avec repli natif
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, char);
    } catch { /* execCommand déprécié mais encore supporté */ }
    if (inserted) {
      current = String(el.value ?? current);
    } else {
      current += char;
      setNativeValue(el, current);
    }
    // keypress (caractères imprimables) + input + keyup, comme un vrai clavier
    if (char !== "\n") {
      el.dispatchEvent(new Event("keypress", { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true, composed: true, data: char, inputType: "insertText",
    }));
    fireKey(el, "keyup", char);
    // Délai humain ultra-rapide : 6–24 ms/char (~50–150 cps) + pause mot occasionnelle
    await sleep(char === " " && Math.random() < 0.15 ? rand(40, 90) : rand(6, 24));
  }

  if (commit) {
    // composed:true → l'événement traverse le shadowRoot jusqu'à Angular
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    el.dispatchEvent(new FocusEvent("blur", { bubbles: true, composed: true }));
  }
}

// --- Remplissage d'un <input type="file"> via DataTransfer (contournement de la
//     restriction navigateur qui interdit d'assigner .value sur un file input) ---
async function fillFileInputs(cvFile) {
  if (!cvFile?.dataUrl) return 0;
  // Décodage base64 → File (sans fetch, pour éviter les restrictions CSP)
  let file;
  try {
    const comma = cvFile.dataUrl.indexOf(",");
    const base64 = comma >= 0 ? cvFile.dataUrl.slice(comma + 1) : cvFile.dataUrl;
    const mime = cvFile.type || "application/octet-stream";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    file = new File([blob], cvFile.name || "cv.pdf", { type: mime });
  } catch (e) {
    console.warn("[Hautomatique] décodage CV impossible :", e);
    return 0;
  }
  const inputs = [...querySelectorAllDeep('input[type="file"]')];
  let n = 0;
  for (const input of inputs) {
    // Fichier déjà joint (1er passage / ajout manuel) → on conserve
    if (input.disabled || input.files?.length > 0) continue;
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      flashField(input);
      n++;
    } catch (e) {
      console.warn("[Hautomatique] file input ignoré :", e);
    }
  }
  return n;
}

// --- Surbrillance verte éphémère pour montrer ce qui a été rempli ---
function flashField(el) {
  try {
    const prev = el.style.boxShadow;
    el.style.boxShadow = "0 0 0 3px rgba(5,150,105,.45)";
    el.style.transition = "box-shadow .4s ease";
    setTimeout(() => { el.style.boxShadow = prev; }, 1200);
  } catch { /* champ sans style (SVG...) */ }
}
