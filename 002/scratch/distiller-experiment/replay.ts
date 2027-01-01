
import { DISTILL_SYSTEM_PROMPT, buildDistillUserPrompt, parseDistillationEdit, applyNotesEdit } from "/Users/josh/code/streams/server/distill.ts";
const [, , out, ...specs] = process.argv; // session:variant:model:thinking:runs
const digs = await Bun.file("/tmp/distill-exp2/digests.json").json();
const META: any = { s1: ["#2","Set up v0.1.0 release publishing flow",2], s2: ["#1","Explore ai codebase basics",1] };
const runs: any = {}, log: any[] = [];
async function chain(ses: string, name: string, model: string, th: string) {
  let t: any = null, brief = `# ${META[ses][1]}`, carry = ""; const hist: any[] = [];
  for (const [i, d] of digs[ses].entries()) {
    let tr = (carry + "\n\n" + d).trim(); carry = "";
    const asst = [...tr.matchAll(/ASSISTANT:\n([\s\S]*?)(?=\n\n(?:USER:|\[tool\]|ASSISTANT:)|$)/g)].reduce((n, m) => n + m[1].length, 0);
    if (!asst || (!tr.includes("[tool]") && asst < 120)) { hist.push({ turn: i + 1, ...t, brief }); continue; }
    if (tr.length > 16000) tr = "... [earlier turns trimmed]\n\n" + tr.slice(-16000);
    const user = buildDistillUserPrompt({ projectName: "streams", workspaceTitle: META[ses][1], streamNumber: META[ses][2], currentBrief: brief, existingThread: t && { title: t.title, summary: t.summary, body: t.notes }, transcript: tr });
    const t0 = Date.now();
    const p = Bun.spawn(["omp","-p","--no-session","--no-tools","--tools=","--no-lsp","--untrusted-project","--cwd","/Users/josh/code/streams","--model",model,"--thinking",th,"--system-prompt",DISTILL_SYSTEM_PROMPT,user], { cwd: "/tmp", stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const raw = await new Response(p.stdout).text(); const e = parseDistillationEdit(raw);
    const rec: any = { name, turn: i + 1, s: (Date.now() - t0) / 1000, status: e === null ? "FAIL" : e === "skip" ? "skip" : "ok" };
    if (e === null) { carry = tr; rec.raw = raw.slice(0, 400); }
    else if (e !== "skip") { rec.removed = e.remove.length; rec.added = e.add.flatMap((a) => a.items).length; t = { title: e.title, summary: e.summary, notes: applyNotesEdit(t?.notes ?? "", e) }; if (e.brief) brief = e.brief; }
    log.push(rec); hist.push({ turn: i + 1, ...t, brief });
  }
  runs[name] = hist;
}
await Promise.all(specs.flatMap((s) => { const [ses, v, m, th, n] = s.split("|"); return Array.from({ length: +n }, (_, r) => chain(ses, `${v}${r}`, m, th)); }));
await Bun.write(out, JSON.stringify({ runs, log }));
console.log("done", Object.keys(runs).length, "fails", log.filter((l) => l.status === "FAIL").length, "of", log.length);
