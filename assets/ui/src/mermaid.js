// Keep Markdown source in its original <code> node so live editing stays lossless.
let library;
let queue = Promise.resolve();
let nextId = 0;
const states = new WeakMap();

function loadMermaid() {
  if (!library) {
    library = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/app/mermaid.min.js";
      script.onload = () => resolve(window.mermaid);
      script.onerror = () => {
        script.remove();
        library = null;
        reject(new Error("Could not load the diagram renderer."));
      };
      document.head.append(script);
    });
  }
  return library;
}

export function renderMermaid(root) {
  const theme = document.documentElement.dataset.color === "dark" ? "dark" : "default";
  const jobs = [...root.querySelectorAll("pre > code.language-mermaid")].map((code) => {
    const source = code.textContent;
    const previous = states.get(code);
    if (previous?.source === source && previous.theme === theme) return previous.promise;
    const state = { source, theme, output: previous?.output };
    states.set(code, state);
    // Mermaid uses shared configuration and a temporary DOM; serialize its work.
    state.promise = queue = queue.then(async () => {
      if (!code.isConnected || states.get(code) !== state) return;
      const pre = code.parentElement;
      try {
        const mermaid = await loadMermaid();
        if (!code.isConnected || states.get(code) !== state) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme,
          // Document directives must not weaken the host's safety policy.
          secure: ["secure", "securityLevel", "startOnLoad", "suppressErrorRendering",
            "maxTextSize", "maxEdges", "dompurifyConfig"],
        });
        const { svg } = await mermaid.render(`markora-mermaid-${++nextId}`, source);
        if (!code.isConnected || states.get(code) !== state) return;
        const output = document.createElement("div");
        output.className = "mermaid-diagram";
        output.setAttribute("role", "img");
        output.setAttribute("aria-label", "Mermaid diagram");
        output.innerHTML = svg;
        state.output?.remove();
        pre.after(output);
        state.output = output;
        pre.hidden = true;
      } catch (error) {
        if (!code.isConnected || states.get(code) !== state) return;
        pre.hidden = false;
        state.output?.remove();
        const output = document.createElement("div");
        output.className = "mermaid-error";
        output.setAttribute("role", "status");
        output.textContent = "Unable to render Mermaid diagram. Check the diagram syntax.";
        output.title = String(error?.message || error);
        pre.after(output);
        state.output = output;
      }
    });
    return state.promise;
  });
  return Promise.all(jobs);
}

// Theme changes also affect diagrams in previews already present in the DOM.
let lastColor = document.documentElement.dataset.color;
new MutationObserver(() => {
  const color = document.documentElement.dataset.color;
  if (lastColor === color) return;
  lastColor = color;
  renderMermaid(document);
}).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-color"],
});
