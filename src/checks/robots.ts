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
      if (value) current.agents.push(value.toLowerCase());
    } else if (key === 'allow' || key === 'disallow') {
      collectingAgents = false;
      if (current && value) current.rules.push({ allow: key === 'allow', pattern: value });
    } else if (key === 'sitemap') {
      if (value) robots.sitemaps.push(value);
    }
  }
  return robots;
}

function patternRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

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
  const token = userAgent.trim().toLowerCase();
  let agent: string | null = null;
  for (const g of robots.groups) {
    for (const a of g.agents) {
      if (a !== '*' && token.startsWith(a) && (agent === null || a.length > agent.length)) agent = a;
    }
  }
  if (agent === null && robots.groups.some((g) => g.agents.includes('*'))) agent = '*';
  if (agent === null) return { allowed: true, rule: null, group: null };

  let best: RobotsRule | null = null;
  for (const g of robots.groups) {
    if (!g.agents.includes(agent)) continue;
    for (const rule of g.rules) {
      if (!patternRegex(rule.pattern).test(path)) continue;
      if (best === null || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)) best = rule;
    }
  }
  if (best === null) return { allowed: true, rule: null, group: agent };
  return { allowed: best.allow, rule: `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}`, group: agent };
}
