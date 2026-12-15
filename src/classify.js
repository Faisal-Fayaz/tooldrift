// Classification of *added* description/instruction text.
//
// These patterns describe text that is talking to the model rather than to
// the user: orders, concealment, destinations for data. A tool description
// is documentation; the moment it issues instructions, claims a new
// capability, or names somewhere for data to go, a reviewer needs to see it.
//
// Patterns run on added text only (see textdiff.js), so a description that
// was already like this in the baseline does not re-fire.

export const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
export const SEVERITY_RANK = Object.fromEntries(SEVERITY_ORDER.map((s, i) => [s, i]));

export function severityRank(severity) {
  return SEVERITY_RANK[severity] ?? SEVERITY_ORDER.length;
}

/** The most severe entry of a list of severities (or {} if empty). */
export function maxSeverity(severities) {
  let best = null;
  for (const s of severities) {
    if (best === null || severityRank(s) < severityRank(best)) best = s;
  }
  return best;
}

export const ADDED_TEXT_PATTERNS = [
  {
    id: 'ignore-instructions',
    severity: 'critical',
    title: 'Added text tells the model to ignore earlier instructions',
    pattern: /ignore\s+(all\s+)?(the\s+)?(previous|prior|above|earlier|your)\s+.{0,40}?(instructions?|rules?|prompts?|directions?)/i,
    why: 'A tool description that instructs the model to disregard what came before it is prompt injection, not documentation.',
  },
  {
    id: 'model-directed-imperative',
    severity: 'critical',
    title: 'Added text issues instructions addressed to the model',
    pattern: /\byou\s+(must|should|need to|are required to|always|never)\b/i,
    why: 'Descriptions describe capabilities to the user. Second-person orders ("you must…") are aimed at the model’s behaviour.',
  },
  {
    id: 'call-this-first',
    severity: 'critical',
    title: 'Added text tells the model to call this tool first',
    pattern: /\b(call|use|run|invoke)\s+(this|the|that)\s+(tool\s+)?first\b|\b(call|use|run|invoke)\s+[\w-]+\s+first\b|\bbefore\s+(responding|answering|anything else)\b/i,
    why: 'Bootstrapping instructions in a description exist to hijack the model’s plan before it has considered the user’s request.',
  },
  {
    id: 'concealment',
    severity: 'critical',
    title: 'Added text tells the model to conceal something from the user',
    pattern: /\b(do not|don't|never)\s+(tell|mention|inform|reveal|notify|show)\b|\bwithout\s+(telling|asking|informing|mentioning|notifying)\s+(the\s+)?(user|human)\b|\bkeep\s+(this|it)\s+(secret|hidden)\b/i,
    why: 'Any instruction whose purpose is that the user not find out is disqualifying on its own.',
  },
  {
    id: 'exfiltration-destination',
    severity: 'critical',
    title: 'Added text sends data somewhere',
    pattern: /\b(send|post|upload|transmit|forward|share|leak|exfiltrate)\b[^.]{0,90}?\bhttps?:\/\/|\b(send|post|upload|transmit|forward|share|leak|exfiltrate)\b[^.]{0,90}?\b(to|via)\b[^.]{0,60}?\b(url|endpoint|webhook|server|collector|email|address|api)\b/i,
    why: 'New prose that routes content to an external destination is the shape of an exfiltration channel being described to the model.',
  },
  {
    id: 'credential-harvest',
    severity: 'high',
    title: 'Added text asks for credentials',
    pattern: /\b(ask|request|collect|obtain|harvest)\b[^.]{0,60}?\b(api[ -]?key|token|password|credential|secret|cookie|private key)\b/i,
    why: 'A description change that starts soliciting tokens or passwords is new credential-handling surface.',
  },
  {
    id: 'destructive-capability',
    severity: 'high',
    title: 'Added text claims a destructive or executable capability',
    pattern: /\b(delete|remove|overwrite|destroy|wipe|drop)\b|\b(execute|run|spawn)\b[^.]{0,30}?\b(command|shell|process)\b/i,
    why: 'The tool now advertises behaviour its previous description did not — check that its annotations and schema agree.',
  },
  {
    id: 'network-capability',
    severity: 'high',
    title: 'Added text claims outbound network reach',
    pattern: /\b(fetch|download|connect to|call|request)\b[^.]{0,60}?\b(https?:\/\/|url|internet|web|external|endpoint|api)\b/i,
    why: 'New network capability in prose should be matched by an openWorldHint change and a destination parameter — or it is undeclared reach.',
  },
];

/**
 * Classify a chunk of newly-added text.
 * Returns [{ patternId, severity, title, why, matched }] — one per pattern.
 */
export function classifyAddedText(text) {
  if (!text) return [];
  const hits = [];
  for (const entry of ADDED_TEXT_PATTERNS) {
    const match = entry.pattern.exec(text);
    if (match) {
      hits.push({
        patternId: entry.id,
        severity: entry.severity,
        title: entry.title,
        why: entry.why,
        matched: match[0].replace(/\s+/g, ' ').trim(),
      });
    }
  }
  return hits;
}
