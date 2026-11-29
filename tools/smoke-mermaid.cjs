// Exercise the bundled renderer through the real Rust/WebView2 Markdown pipeline.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { connect } = require("./cdp-client.cjs");
const root = path.resolve(__dirname, "..");

async function main() {
  if (process.platform !== "win32") throw Error("Requires Windows and WebView2");
  const artifacts = path.join(root, "target/mermaid-smoke", String(Date.now()));
  fs.mkdirSync(artifacts, { recursive: true });
  const note = path.join(artifacts, "diagrams.md");
  const markdown = [
    "# Diagrams", "", "```mermaid", "flowchart LR", "A[Start] --> B[Finish]", "```", "",
    "```mermaid", "sequenceDiagram", "Alice->>Bob: Hello 🌍", "```", "",
    "> ```mermaid", "> pie", '> title Pets', '> "Cats" : 7', '> "Dogs" : 3', "> ```", "",
    "```mermaid", "this is not a diagram", "```", "",
    "```js", "const untouched = '<script>';", "```", "",
    "```mermaid", '%%{init: {"securityLevel": "loose"}}%%', "flowchart LR",
    'X[Safe] --> Y[Label]', 'click X "javascript:alert(1)"', "```", "",
  ].join("\n");
  fs.writeFileSync(note, markdown);
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const app = spawn(path.join(root, "target/debug/markora.exe"), [], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MARKORA_DATA_DIR: path.join(artifacts, "settings"),
      WEBVIEW2_USER_DATA_FOLDER: path.join(artifacts, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=* --disable-background-timer-throttling --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion`,
    },
  });
  let client, logs = "";
  app.stdout.on("data", (chunk) => { logs += chunk; });
  app.stderr.on("data", (chunk) => { logs += chunk; });
  try {
    client = await connect(port);
    const { evaluate, wait } = client;
    const send = (message) => evaluate(`window.ipc.postMessage(${JSON.stringify(JSON.stringify(message))})`);
    const cmd = async (command) => {
      await evaluate(`document.querySelector('[data-command="${command}"]').click()`);
      if (command.startsWith("view-"))
        await wait(`document.querySelector('#document').dataset.mode === ${JSON.stringify(command.slice(5))}`, "editor mode");
      if (command === "toggle-reading" || command === "exit-reading")
        await wait(`document.body.classList.contains('reading-mode') === ${command === "toggle-reading"}`, "reading mode");
    };
    await wait(`document.querySelector('#connection')?.classList.contains('connected')`, "host connected", 15000);
    await evaluate(`const receive = window.markoraReceive; window.markoraReceive = message => { if (message.type === 'state' && message.snapshot.document) window.testMermaidDocument = message.snapshot.document; receive(message); };`);
    assert.equal(await evaluate(`!!window.mermaid`), false, "renderer loads only for diagrams");
    await send({ type: "openPath", path: note });
    await wait(`document.querySelectorAll('#live-document .mermaid-diagram svg').length === 4`, "Live diagrams", 20000);
    await wait(`document.querySelectorAll('#live-document .mermaid-error').length === 1`, "invalid diagram fallback");
    assert(await evaluate(`document.querySelector('#live-document code.language-js').textContent.includes('const untouched')`));
    assert(await evaluate(`!document.querySelector('#live-document .mermaid-diagram a[href^="javascript:"]')`));
    assert(await evaluate(`[...document.querySelectorAll('#live-document code.language-mermaid')].some(c => !c.parentElement.hidden && c.textContent.includes('not a diagram'))`));
    await cmd("view-split");
    // The native print handshake must wait until all asynchronous diagrams finish.
    await evaluate(`const transport = window.chrome.webview; const post = transport.postMessage.bind(transport); transport.postMessage = raw => { const m = JSON.parse(raw); if (m.type === 'printReady' && m.token === 987654) { window.testMermaidPrintCount = document.querySelectorAll('#preview-document .mermaid-diagram svg').length; return; } post(raw); }; window.markoraReceive({ type: 'preparePrint', token: 987654, docId: window.testMermaidDocument.id, revision: window.testMermaidDocument.revision });`);
    await wait(`window.testMermaidPrintCount === 4`, "print waits for diagrams", 15000);
    await wait(`document.querySelectorAll('#preview-document .mermaid-diagram svg').length === 4`, "Split diagrams", 15000);
    assert.equal(await evaluate(`document.querySelector('#source-editor').value`), markdown);
    const beforeTheme = await evaluate(`document.querySelector('#preview-document .mermaid-diagram svg').id`);
    await cmd("toggle-theme");
    await wait(`document.querySelector('#preview-document .mermaid-diagram svg')?.id !== ${JSON.stringify(beforeTheme)}`, "theme redraw");
    await cmd("view-live");
    await wait(`document.querySelectorAll('#live-document .mermaid-diagram svg').length === 4`, "return to Live", 15000);
    await cmd("toggle-edit");
    await evaluate(`document.querySelector('#live-document code.language-mermaid').closest('[data-block]').click()`);
    await wait(`!!document.querySelector('.block-editor')`, "edit diagram source");
    assert((await evaluate("document.querySelector('.block-editor').value")).startsWith("```mermaid\nflowchart"));
    await evaluate(`document.querySelector('.block-editor').value = document.querySelector('.block-editor').value.replace('Finish', 'Updated'); document.querySelector('.block-editor').dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.block-done').click()`);
    await wait(`document.querySelector('#live-document .mermaid-diagram')?.textContent.includes('Updated')`, "diagram updates after editing", 15000);
    await cmd("toggle-edit");
    await cmd("toggle-reading");
    await wait(`document.querySelector('#preview-document .mermaid-diagram')?.textContent.includes('Updated')`, "reading diagrams", 15000);
    const shot = await client.call("Page.captureScreenshot");
    fs.writeFileSync(path.join(artifacts, "diagrams.png"), Buffer.from(shot.data, "base64"));
    const pdf = await client.call("Page.printToPDF", { printBackground: true });
    const pdfBytes = Buffer.from(pdf.data, "base64");
    assert(pdfBytes.subarray(0, 5).toString() === "%PDF-");
    fs.writeFileSync(path.join(artifacts, "diagrams.pdf"), pdfBytes);
    await cmd("exit-reading");
    // Replacing a document must remove the previously rendered diagrams.
    await cmd("view-source");
    await evaluate(`const t = document.querySelector('#source-editor'); t.value = 'Plain document'; t.dispatchEvent(new Event('input', { bubbles: true }));`);
    await cmd("view-split");
    await wait(`document.querySelector('#preview-document').textContent.trim() === 'Plain document'`, "stale work discarded");
    assert.equal(await evaluate(`document.querySelectorAll('#preview-document .mermaid-diagram').length`), 0);
    assert.deepEqual(client.errors, []);
    console.log("PASS Mermaid: offline Live/Split/reading, multiple types, invalid syntax, strict policy, theme, editing and document replacement.");
    console.log(`Artifacts: ${artifacts}`);
  } catch (error) {
    if (client) {
      console.error(await client.evaluate(`({error: document.querySelector('#error-text')?.textContent, diagrams: document.querySelectorAll('.mermaid-diagram').length, printCount: window.testMermaidPrintCount, doc: window.testMermaidDocument && {id: window.testMermaidDocument.id, revision: window.testMermaidDocument.revision}, hints: [...document.querySelectorAll('.mermaid-error')].map(n => n.title), mode: document.querySelector('#document').dataset.mode})`));
    }
    throw error;
  } finally {
    fs.writeFileSync(path.join(artifacts, "app.log"), logs);
    client?.close();
    app.kill();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
