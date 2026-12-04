/**
 * Team guides use the Agent Skills format: a SKILL.md file with a short
 * header (name and description, between --- lines) and the instructions
 * below it. The assistant sees every guide's name and description, and reads
 * the instructions of the one that fits the request (progressive loading).
 * Shared by the server and the web app.
 */

export const GUIDE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const GUIDE_LIMITS = { name: 64, description: 1_024, body: 30_000, perTeam: 50 } as const;

export interface GuideText {
  name: string;
  description: string;
  body: string;
}

function unquote(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.startsWith('"') ? s.slice(1, -1).replace(/\\"/g, '"').replace(/\n/g, '\n') : s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Reads a SKILL.md file. The header is simple YAML: `key: value` lines, quoted
 * values, and folded (`>`) or literal (`|`) blocks of indented lines. Other
 * keys are ignored. Without a header, the whole text is the body.
 */
export function parseSkillFile(text: string): GuideText {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { name: '', description: '', body: src.trim() };
  const fields: Record<string, string> = {};
  const lines = m[1]!.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!;
    if (/^[>|][+-]?$/.test(value.trim())) {
      const literal = value.trim().startsWith('|');
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]!) || lines[i + 1] === '')) block.push(lines[++i]!.trim());
      value = literal ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim();
    } else {
      value = unquote(value);
    }
    fields[key] = value;
  }
  return { name: (fields['name'] ?? '').trim(), description: (fields['description'] ?? '').trim(), body: src.slice(m[0].length).trim() };
}

/** Writes a guide as a SKILL.md file, to download it or use it elsewhere. */
export function skillFile(g: GuideText): string {
  return `---\nname: ${g.name}\ndescription: ${JSON.stringify(g.description)}\n---\n\n${g.body.trim()}\n`;
}

/** What is wrong with a guide, as message keys for the person; empty when it can be saved. */
export function guideProblems(g: GuideText): ('guide.name' | 'guide.description' | 'guide.body')[] {
  const out: ('guide.name' | 'guide.description' | 'guide.body')[] = [];
  if (!GUIDE_NAME.test(g.name) || g.name.length > GUIDE_LIMITS.name) out.push('guide.name');
  if (!g.description.trim() || g.description.length > GUIDE_LIMITS.description) out.push('guide.description');
  if (!g.body.trim() || g.body.length > GUIDE_LIMITS.body) out.push('guide.body');
  return out;
}
