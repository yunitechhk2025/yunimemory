export function setupCases({ el, api, post }) {
  let demoCase = null;
  let demoLoadSequence = 0;
  const demoPath = (id) => "demo/cases/" + encodeURIComponent(id);
  const demoLink = (tail) => location.origin + "/admin/api/" + demoPath(demoCase.case.id) + tail;
  const demoStatus = (message) => { document.getElementById("demoStatus").textContent = message; };

  function demoTemplates() {
    const source = demoCase?.sources[0]?.id || "";
    const version = demoCase?.case.revision || 0;
    const photo = demoCase?.sources.find(item => item.mime.startsWith("image/"))?.id;
    const file = demoCase?.files[0];
    return {
      intake: ["Confirm intake", { fields: [{ key: "scope", value: "", sourceId: source, confirmed: false }], required: ["scope", "location", "quantity"] }],
      quote: ["Calculate quote", { rules: [{ item: "inspection", label: "Inspection", group: "base", quantityField: "quantity",
        sourceId: source, sheet: "", cell: "B2", optional: false, confirmCached: false }], required: [] }],
      household: ["Household rules and menu", { rules: [{ id: "R1", text: "", private: false }], translations: [], menu: [], menuTranslations: [], shopping: [] }],
      translate: ["Draft staff or menu translation", { language: "tl", purpose: "staff_rules" }],
      acknowledgement: ["Record staff reply", { version, response: "1", sourceId: source }],
      meeting: ["Minutes and follow-up", { date: "", notes: "", actions: [{ id: "M1", action: "", owner: "", due: "", status: "open" }], decisions: [], questions: [] }],
      follow_up: ["Update one follow-up", { actionId: "M1", status: "closed" }],
      site: ["Engineering record", { recordType: "site_visit", reference: "", date: "", observations: "", sourceIds: source ? [source] : [] }],
      report: ["Generate report files", { reportType: "survey", body: "", photos: photo ? [{ sourceId: photo, caption: "" }] : [], pdf: false }],
      interpret: ["Draft source observations", { sourceId: source }],
      transcribe: ["Draft voice transcript", { sourceId: source }],
      confirm_transcript: ["Confirm voice transcript", { sourceId: source, transcript: "" }],
      export_pdf: ["Export a saved HTML version to PDF", { fileVersion: file?.revision || 0, filename: file?.filename || "" }],
      review: ["Review a version", { version, decision: "approved", note: "" }],
      delivery: ["Record delivery evidence", { fileVersion: file?.revision || 0, filename: file?.filename || "", recipient: "", channel: "", status: "prepared" }],
      research: ["Record research sources", { references: [{ url: "", checkedOn: "", sourceId: source, note: "", uncertainty: "" }] }],
    };
  }

  function demoTemplate() {
    const action = document.getElementById("demoAction").value;
    document.getElementById("demoPayload").value = JSON.stringify(demoTemplates()[action][1], null, 2);
  }

  function renderDemo(view) {
    const form = document.getElementById("demoAction");
    if (view && form.dataset.caseId !== view.case.id) {
      document.getElementById("demoUpload").reset();
      document.getElementById("demoLink").reset();
    }
    demoCase = view;
    document.getElementById("demoWork").hidden = !view;
    if (!view) return;
    const caseId = view.case.id;
    document.getElementById("demoSources").replaceChildren(...view.sources.map(item => {
      const details = el("details", {}, el("summary", {}, item.name + " · " + item.status),
        el("div", { class: "sub" }, item.id, item.detail ? " · " + item.detail : ""));
      details.addEventListener("toggle", async () => {
        if (!details.open || details.querySelector("pre")) return;
        await handleDemo(async () => {
          const inspected = await api(demoPath(caseId) + "/sources/" + item.id);
          details.append(el("pre", {}, JSON.stringify(inspected.inspection, null, 2)));
        });
      });
      return el("li", {}, details, el("a", { href: demoLink("/sources/" + item.id + "/download") }, "Download source"));
    }));
    document.getElementById("demoFiles").replaceChildren(...view.files.map(item => {
      const href = demoLink("/files/" + item.revision + "/" + encodeURIComponent(item.filename));
      return el("li", {}, el("a", { href }, item.filename + " · revision " + item.revision),
        item.mime === "text/html" ? [" · ", el("a", { href: href + "?view=print", target: "_blank", rel: "noopener" }, "Print / Save as PDF")] : null);
    }));
    document.getElementById("demoVersions").replaceChildren(...view.versions.map(item =>
      el("details", {}, el("summary", {}, "Revision " + item.revision + " · " + item.kind), el("pre", {}, JSON.stringify(item.data, null, 2)))));
    const action = form;
    if (!action.options.length) {
      action.replaceChildren(...Object.entries(demoTemplates()).map(([value, [label]]) => el("option", { value }, label)));
      demoTemplate();
    } else if (action.dataset.caseId !== caseId) {
      demoTemplate();
    }
    action.dataset.caseId = caseId;
  }

  async function loadDemo(caseId) {
    const request = ++demoLoadSequence;
    const picker = document.getElementById("demoPicker");
    const selected = caseId || picker.value;
    renderDemo(null);
    const cases = await api("demo/cases");
    if (request !== demoLoadSequence) return;
    picker.replaceChildren(...cases.map(item => el("option", { value: item.id }, item.title + " · " + item.kind)));
    if (cases.some(item => item.id === selected)) picker.value = selected;
    const view = picker.value ? await api(demoPath(picker.value)) : null;
    if (request === demoLoadSequence) renderDemo(view);
  }

  function openDemoProject() {
    if (!demoCase || demoCase.case.id !== document.getElementById("demoPicker").value) {
      throw new Error("Wait for the selected case to open.");
    }
    return demoCase.case;
  }

  async function handleDemo(operation) {
    try { await operation(); }
    catch (err) { demoStatus(err.message); }
  }

  document.getElementById("demoPicker").addEventListener("change", () => handleDemo(() => loadDemo()));
  document.getElementById("demoReload").addEventListener("click", () => handleDemo(() => loadDemo()));
  document.getElementById("demoAction").addEventListener("change", demoTemplate);
  document.getElementById("demoCreate").addEventListener("submit", event => {
    event.preventDefault();
    const form = event.currentTarget;
    void handleDemo(async () => {
      const project = await post("demo/cases", Object.fromEntries(new FormData(form)));
      form.reset();
      await loadDemo(project.id);
      demoStatus("Case created.");
    });
  });
  document.getElementById("demoUpload").addEventListener("submit", event => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("file");
    void handleDemo(async () => {
      const project = openDemoProject();
      if (!file || file.size < 1 || file.size > 6 * 1024 * 1024) throw new Error("Choose a file between 1 byte and 6 MiB.");
      const query = new URLSearchParams({ revision: project.revision });
      const res = await fetch(demoLink("/sources?" + query), { method: "POST", credentials: "same-origin",
        headers: { "X-Requested-With": "yunimemory", "Content-Type": "application/octet-stream", "X-Yuni-Filename": encodeURIComponent(file.name) },
        body: file });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || "Upload failed.");
      if (demoCase?.case.id === project.id) {
        form.reset();
        await loadDemo(project.id);
        if (demoCase?.case.id === project.id) demoTemplate();
      }
      demoStatus("Source added · " + result.status);
    });
  });
  document.getElementById("demoLink").addEventListener("submit", event => {
    event.preventDefault();
    const form = event.currentTarget;
    void handleDemo(async () => {
      const project = openDemoProject();
      await post(demoPath(project.id) + "/whatsapp-source", { messageId: new FormData(form).get("messageId"), expectedRevision: project.revision });
      if (demoCase?.case.id === project.id) {
        form.reset();
        await loadDemo(project.id);
        if (demoCase?.case.id === project.id) demoTemplate();
      }
      demoStatus("WhatsApp source linked.");
    });
  });
  document.getElementById("demoEdit").addEventListener("submit", event => {
    event.preventDefault();
    void handleDemo(async () => {
      const project = openDemoProject();
      const action = document.getElementById("demoAction").value;
      const details = JSON.parse(document.getElementById("demoPayload").value);
      const saved = await post(demoPath(project.id) + "/actions", { ...details, action, expectedRevision: project.revision });
      if (demoCase?.case.id === project.id) await loadDemo(project.id);
      demoStatus("Saved revision " + saved.revision + (saved.data.issues?.length ? " · review open issues in History." : "."));
    });
  });

  return () => handleDemo(() => loadDemo());
}
