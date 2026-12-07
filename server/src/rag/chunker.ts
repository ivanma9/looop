import { createHash } from "node:crypto";
import { Tier } from "@looop/shared";
import type { Chunk } from "./types";

const MAX_CHARS = 900; // target size of a whole chunk, header included
const OVERLAP_CHARS = 120;
const LEAD_IN_CHARS = 300; // a table never orphans a lead-in shorter than this
const TIER_TAG = /^<!--\s*tiers:([^>]*)-->$/;
const WHOLE_LINE = /\S.*/g;
const SENTENCE = /\S.*?(?:[.!?](?=\s|$)|$)/g;

interface Section {
  name: string;
  tiers: string[];
  body: string;
}

/** A piece of a section that is never cut: a paragraph, a list item, a sentence of an oversize paragraph, or a whole table. */
interface Atom {
  start: number;
  end: number;
  table: boolean;
}

export function chunkDocument(docId: string, markdown: string): Chunk[] {
  const { meta, body } = parseFrontMatter(markdown.replace(/\r\n?/g, "\n"));
  const docTitle = meta.title;
  if (!docTitle) throw new Error(`${docId}: front matter needs a title`);
  const docType = meta.type;
  if (docType !== "policy" && docType !== "troubleshooting") {
    throw new Error(`${docId}: front matter type must be "policy" or "troubleshooting"`);
  }

  const chunks: Chunk[] = [];
  const seen = new Set<string>();
  for (const section of splitSections(docId, body)) {
    const header = `${docTitle} › ${section.name}\n\n`;
    splitBody(section.body, MAX_CHARS - header.length).forEach((piece, index) => {
      const id = `${docId}#${slug(section.name)}-${index}`;
      // A silent upsert would let one section overwrite another.
      if (seen.has(id)) throw new Error(`${docId}: duplicate section "${section.name}"`);
      seen.add(id);
      const content = header + piece;
      chunks.push({
        id,
        docId,
        docTitle,
        section: section.name,
        docType,
        tiers: section.tiers,
        content,
        contentHash: createHash("sha256").update(content).digest("hex"),
      });
    });
  }
  return chunks;
}

function parseFrontMatter(md: string): { meta: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(md);
  if (!match) return { meta: {}, body: md };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { meta, body: md.slice(match[0].length) };
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Splits at H2/H3. Text before the first heading (including an H1) is not indexed. */
function splitSections(docId: string, body: string): Section[] {
  const sections: Section[] = [];
  const lines = body.split("\n");
  let h2 = "";
  let h2Tiers: string[] | undefined;
  let current: { name: string; tiers: string[]; lines: string[] } | undefined;

  const close = () => {
    const text = current?.lines.join("\n").trim();
    if (current && text) sections.push({ name: current.name, tiers: current.tiers, body: text });
  };

  for (let i = 0; i < lines.length; i++) {
    const heading = /^(#{2,3}) +(.+?) *$/.exec(lines[i]!);
    if (!heading) {
      current?.lines.push(lines[i]!);
      continue;
    }
    close();
    const isH2 = heading[1] === "##";
    const name = isH2 || !h2 ? heading[2]! : `${h2} › ${heading[2]}`;

    // The tag is the first non-blank line after the heading.
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trim()) j++;
    const tag = TIER_TAG.exec(lines[j]?.trim() ?? "");
    if (tag) i = j;

    const own = tag ? parseTiers(docId, name, tag[1]!) : undefined;
    if (isH2) {
      h2 = name;
      h2Tiers = own;
    }
    // An H3 inherits its H2's tags, so an untagged subsection can't leak a restricted section.
    current = { name, tiers: own ?? (isH2 ? undefined : h2Tiers) ?? ["all"], lines: [] };
  }
  close();
  return sections;
}

function parseTiers(docId: string, section: string, list: string): string[] {
  const tiers = list.split(",").map((t) => t.trim());
  for (const t of tiers) {
    // A typo would hide the section from everyone.
    if (!Tier.safeParse(t).success) throw new Error(`${docId}: unknown tier "${t}" in section "${section}"`);
  }
  return [...new Set(tiers)];
}

/**
 * Packs paragraphs and list items into chunks of at most `max` chars; each chunk after the first
 * starts with the last ~OVERLAP_CHARS of the previous one. Tables are atoms, so they are never cut.
 * shortcut: a single sentence longer than `max` becomes one oversize chunk; split on words if the corpus needs it.
 */
function splitBody(body: string, max: number): string[] {
  if (body.length <= max) return [body];

  const atoms = atomize(body, max);
  const tables = atoms.filter((a) => a.table);
  const pieces: string[] = [];
  let from = atoms[0]!.start;
  let i = 0;
  while (i < atoms.length) {
    let end = atoms[i++]!.end; // a chunk always takes its first atom, however long
    while (i < atoms.length) {
      const next = atoms[i]!;
      const fits = next.end - from <= max;
      if (!fits && !(next.table && end - from < LEAD_IN_CHARS)) break;
      end = next.end;
      i++;
    }
    pieces.push(body.slice(from, end));
    if (i >= atoms.length) break;

    // Next chunk starts ~OVERLAP_CHARS back, on a word boundary and never inside a table.
    from = Math.max(from, end - OVERLAP_CHARS);
    const table = tables.find((t) => t.start < from && from < t.end);
    if (table) from = table.end;
    while (from > 0 && from < atoms[i]!.start && !/\s/.test(body[from - 1]!)) from++;
  }
  return pieces;
}

function atomize(body: string, max: number): Atom[] {
  const atoms: Atom[] = [];
  let pos = 0;
  let inTable = false;
  for (const line of body.split("\n")) {
    const text = line.trim();
    const start = pos + line.indexOf(text);
    pos += line.length + 1;
    if (!text) {
      inTable = false;
    } else if (text.startsWith("|")) {
      if (inTable) atoms[atoms.length - 1]!.end = start + text.length;
      else atoms.push({ start, end: start + text.length, table: true });
      inTable = true;
    } else {
      inTable = false;
      // A line that fits is one atom; only an oversize paragraph is cut at sentence ends.
      for (const s of text.matchAll(text.length <= max ? WHOLE_LINE : SENTENCE)) {
        atoms.push({ start: start + s.index, end: start + s.index + s[0].length, table: false });
      }
    }
  }
  return atoms;
}
