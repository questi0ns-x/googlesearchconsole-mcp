export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface RobotsGroup {
  /** Lower-cased user-agent tokens this group applies to. */
  agents: string[];
  rules: RobotsRule[];
}

export interface Robots {
  groups: RobotsGroup[];
  sitemaps: string[];
}

/** Parses robots.txt the way Google does: unknown lines are ignored, an empty Disallow means nothing. */
export function parseRobots(text: string): Robots {
  const robots: Robots = { groups: [], sitemaps: [] };
  let current: RobotsGroup | null = null;
  let collectingAgents = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || !collectingAgents) {
        current = { agents: [], rules: [] };
        robots.groups.push(current);
        collectingAgents = true;
      }
      const agent = productToken(value);
      if (agent) current.agents.push(agent);
    } else if (key === 'allow' || key === 'disallow') {
      collectingAgents = false;
      if (current && value) current.rules.push({ allow: key === 'allow', pattern: value });
    } else if (key === 'sitemap') {
      if (value) robots.sitemaps.push(value);
    }
  }
  return robots;
}

/**
 * One spelling for paths and rules, as Google compares them: non-ASCII
 * characters percent-encoded, escapes in upper case, and escapes of plain
 * letters, digits, "-", ".", "_" and "~" undone.
 */
function normalizePath(text: string): string {
  return text
    .replace(/[^\x00-\x7f]+/g, (run) => [...Buffer.from(run, 'utf8')].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''))
    .replace(/%([0-9a-f]{2})/gi, (escape: string, hex: string) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9._~-]/.test(c) ? c : escape.toUpperCase();
    });
}

/** Matches from the start of the path, left to right in one pass, so no rule can make it slow. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts[0]!;
  if (!path.startsWith(first)) return false;
  if (parts.length === 1) return !anchored || path.length === first.length;
  let at = first.length;
  const middle = anchored ? parts.slice(1, -1) : parts.slice(1);
  for (const part of middle) {
    if (!part) continue;
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  if (!anchored) return true;
  const last = parts[parts.length - 1]!;
  return path.length - last.length >= at && path.endsWith(last);
}

/** The product name at the start of a user-agent value: "Googlebot/2.1" is "googlebot". */
const productToken = (value: string) => (value.startsWith('*') ? '*' : (/^[a-z0-9_-]+/i.exec(value)?.[0] ?? '').toLowerCase());

export interface RobotsVerdict {
  allowed: boolean;
  /** The rule that decided, e.g. "Disallow: /private/". Null when no rule matched. */
  rule: string | null;
  /** The user-agent group that was used. Null when the file has none for this crawler. */
  group: string | null;
}

/**
 * Whether a crawler may fetch a path. Only the most specific group for the
 * crawler applies (never the * group as well); within it the longest
 * matching rule wins and Allow wins a tie.
 */
export function matchRobots(robots: Robots, userAgent: string, path: string): RobotsVerdict {
  const token = productToken(userAgent.trim());
  const target = normalizePath(path);
  let agent: string | null = null;
  for (const g of robots.groups) {
    for (const a of g.agents) {
      if (a !== '*' && (token === a || token.startsWith(`${a}-`)) && (agent === null || a.length > agent.length)) agent = a;
    }
  }
  if (agent === null && robots.groups.some((g) => g.agents.includes('*'))) agent = '*';
  if (agent === null) return { allowed: true, rule: null, group: null };

  let best: RobotsRule | null = null;
  let bestLength = -1;
  for (const g of robots.groups) {
    if (!g.agents.includes(agent)) continue;
    for (const rule of g.rules) {
      const pattern = normalizePath(rule.pattern);
      if (!matches(pattern, target)) continue;
      if (pattern.length > bestLength || (pattern.length === bestLength && rule.allow && !best?.allow)) {
        best = rule;
        bestLength = pattern.length;
      }
    }
  }
  if (best === null) return { allowed: true, rule: null, group: agent };
  return { allowed: best.allow, rule: `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}`, group: agent };
}
