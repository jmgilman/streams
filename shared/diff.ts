/** Parses `git diff` unified output into flat rows a virtualized list can render. */

export interface DiffFileRow {
  kind: "file";
  path: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
  binary: boolean;
  /** Set when the file's permissions changed, e.g. "644 → 755". */
  mode: string | null;
}

export interface DiffHunkRow {
  kind: "hunk";
  path: string;
  text: string;
}

export interface DiffLineRow {
  kind: "add" | "del" | "ctx";
  path: string;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export type DiffRow = DiffFileRow | DiffHunkRow | DiffLineRow;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const OLD_START = /^@@ -(\d+)/;

export function parseUnifiedDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let file: DiffFileRow | null = null;
  let oldNo = 0;
  let newNo = 0;
  // Lines left in the current hunk; content is only read while these are open, so a removed
  // line that happens to start with "-- " is never mistaken for a file header.
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of diff.split("\n")) {
    if (file && (oldLeft > 0 || newLeft > 0)) {
      const marker = line[0];
      if (marker === "\\") continue; // "\ No newline at end of file"
      const text = line.slice(1);
      if (marker === "+") {
        rows.push({ kind: "add", path: file.path, text, oldNo: null, newNo });
        file.additions += 1;
        newNo += 1;
        newLeft -= 1;
      } else if (marker === "-") {
        rows.push({ kind: "del", path: file.path, text, oldNo, newNo: null });
        file.deletions += 1;
        oldNo += 1;
        oldLeft -= 1;
      } else {
        rows.push({ kind: "ctx", path: file.path, text, oldNo, newNo });
        oldNo += 1;
        newNo += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      // "a/<path> b/<path>": both sides are the same path because renames are disabled.
      const rest = line.slice(11);
      const half = (rest.length - 1) / 2;
      const path = Number.isInteger(half) ? rest.slice(half + 3) : rest.slice(rest.lastIndexOf(" b/") + 3);
      file = { kind: "file", path, status: "modified", additions: 0, deletions: 0, binary: false, mode: null };
      rows.push(file);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("old mode ")) file.mode = line.slice(-3);
    else if (line.startsWith("new mode ")) file.mode = `${file.mode} → ${line.slice(-3)}`;
    else if (line.startsWith("+++ b/")) file.path = line.slice(6);
    else if (line.startsWith("Binary files ")) file.binary = true;
    else if (line.startsWith("@@ ")) {
      const header = HUNK_HEADER.exec(line);
      if (!header) continue;
      oldNo = Number(OLD_START.exec(line)![1]);
      newNo = Number(header[2]);
      oldLeft = header[1] === undefined ? 1 : Number(header[1]);
      newLeft = header[3] === undefined ? 1 : Number(header[3]);
      rows.push({ kind: "hunk", path: file.path, text: line });
    }
  }
  return rows;
}
