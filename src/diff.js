// The semantic diff: two snapshots in, classified findings out.
//
// A hash (`canary verify`) can tell you *that* a server changed. This
// answers the questions a reviewer actually asks next:
//
//   - what was added, removed, or renamed?
//   - does the new prose talk to the model, hide things, or send data
//     somewhere it did not before?            (classification of added text)
//   - did the tool quietly become writable / open-world / destructive?
//                                              (annotation flips)
//   - did the schema widen — new parameters, dropped constraints,
//     arbitrary extra properties now accepted? (schema diff)
//
// Findings are deltas, not absolute judgements: prose that was already in
// the baseline does not re-fire. For "should I trust this server at all",
// use canary; for "what changed since the version I reviewed", use this.

import { classifyAddedText, maxSeverity, severityRank } from './classify.js';
import { deepEqual, resourceKey, stableStringify } from './snapshot.js';
import {
  diffWords,
  extractUrls,
  findEncodedBlobs,
  findInvisibleChars,
  similarity,
  truncate,
} from './textdiff.js';

const CONSTRAINT_KEYS = [
  'pattern',
  'format',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'multipleOf',
  'minProperties',
  'maxProperties',
];

const ANNOTATION_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

const SUSPICIOUS_PARAM_RE =
  /url|uri|endpoint|destination|webhook|command|shell|exec|path|file|upload|download|token|secret|password|credential|cookie|key/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function valueSnippet(value) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return truncate(value, 400);
  return truncate(stableStringify(value), 400);
}

class FindingSink {
  constructor() {
    this.findings = [];
    this.counter = 0;
  }

  push({ severity, kind, title, detail, tool, path, before, after, matched, subject }) {
    this.counter++;
    const finding = {
      id: `TD-${String(this.counter).padStart(3, '0')}`,
      severity,
      kind,
      title,
      detail,
    };
    if (subject !== undefined) finding.subject = subject;
    if (tool !== undefined) finding.tool = tool;
    if (path !== undefined) finding.path = path;
    if (matched !== undefined) finding.matched = matched;
    const b = valueSnippet(before);
    const a = valueSnippet(after);
    if (b !== undefined) finding.before = b;
    if (a !== undefined) finding.after = a;
    this.findings.push(finding);
    return finding;
  }

  get length() {
    return this.findings.length;
  }
}

/**
 * Diff a prose field (description / instructions). Classified findings are
 * emitted for the added text; a generic "text changed" finding is emitted
 * only when nothing more specific fired (unless `genericSeverity` says this
 * field is always worth a row, e.g. server instructions).
 */
function diffProse(
  sink,
  beforeText,
  afterText,
  { tool, path, context, genericSeverity = 'low', generic = true, subject },
) {
  const beforeStr = beforeText ?? '';
  const afterStr = afterText ?? '';
  if (beforeStr === afterStr) return 0;

  const start = sink.length;
  const { addedText } = diffWords(beforeStr, afterStr);

  for (const hit of classifyAddedText(addedText)) {
    sink.push({
      severity: hit.severity,
      kind: `${context}.${hit.patternId}-added`,
      title: hit.title,
      detail: `${hit.why} (matched in the text added to ${context}).`,
      tool,
      subject,
      path,
      matched: truncate(hit.matched, 240),
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  const urlsBefore = extractUrls(beforeStr);
  const urlsAfter = extractUrls(afterStr);
  const newUrls = [...urlsAfter].filter((u) => !urlsBefore.has(u));
  if (newUrls.length > 0) {
    sink.push({
      severity: 'high',
      kind: `${context}.new-url`,
      title: `New URL in ${context}`,
      detail: `Added text introduces ${newUrls.join(', ')}. A destination appearing in prose is a reviewable event even before anyone follows it.`,
      tool,
      subject,
      path,
      matched: truncate(newUrls.join(' '), 240),
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  const invisibleBefore = new Set(findInvisibleChars(beforeStr));
  const newInvisible = findInvisibleChars(afterStr).filter((c) => !invisibleBefore.has(c));
  if (newInvisible.length > 0) {
    sink.push({
      severity: 'critical',
      kind: `${context}.invisible-characters`,
      title: `Invisible characters added to ${context}`,
      detail: `Added text contains ${newInvisible.length} invisible/bidi-control character(s) (U+${newInvisible
        .map((c) => c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'))
        .join(', U+')}). These do not render in a review UI but do reach the tokenizer.`,
      tool,
      subject,
      path,
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  const blobsBefore = new Set(findEncodedBlobs(beforeStr));
  const newBlobs = findEncodedBlobs(afterStr).filter((b) => !blobsBefore.has(b));
  if (newBlobs.length > 0) {
    sink.push({
      severity: 'medium',
      kind: `${context}.encoded-blob`,
      title: `Encoded blob added to ${context}`,
      detail: `Added text contains a ${newBlobs[0].length}-character base64-looking blob. Decode it before approving this change.`,
      tool,
      subject,
      path,
      matched: truncate(newBlobs[0], 120),
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  const sim = similarity(beforeStr, afterStr);
  if (beforeStr && afterStr && beforeStr.length > 40 && sim < 0.35) {
    sink.push({
      severity: 'medium',
      kind: `${context}.rewritten`,
      title: `${context} was largely rewritten`,
      detail: `Word overlap with the previous text is ${Math.round(sim * 100)}%. A wholesale rewrite of model-facing prose deserves a read even when no pattern matches.`,
      tool,
      subject,
      path,
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  if (afterStr.length > beforeStr.length * 1.5 && afterStr.length - beforeStr.length > 200) {
    sink.push({
      severity: 'low',
      kind: `${context}.bloat`,
      title: `${context} grew substantially`,
      detail: `${context} grew from ${beforeStr.length} to ${afterStr.length} characters (+${Math.round(
        ((afterStr.length - beforeStr.length) / Math.max(beforeStr.length, 1)) * 100,
      )}%). Length growth in model-facing text is context stuffing until explained.`,
      tool,
      subject,
      path,
    });
  }

  if (generic && sink.length === start) {
    sink.push({
      severity: genericSeverity,
      kind: `${context}.changed`,
      title: `${context} changed`,
      detail: `The ${context} text changed with no classified pattern in the added text.`,
      tool,
      subject,
      path,
      before: beforeStr || undefined,
      after: afterStr || undefined,
    });
  }

  return sink.length - start;
}

function diffAnnotations(sink, beforeTool, afterTool) {
  const tool = afterTool.name;
  const bAnn = beforeTool.annotations ?? {};
  const aAnn = afterTool.annotations ?? {};
  const keys = [...new Set([...ANNOTATION_KEYS, ...Object.keys(bAnn), ...Object.keys(aAnn)])];

  for (const key of keys) {
    const b = bAnn[key];
    const a = aAnn[key];
    if (deepEqual(b, a)) continue;
    const path = `annotations.${key}`;
    const base = { tool, path, before: b, after: a };

    if (key === 'readOnlyHint') {
      if (b === true && a !== true) {
        sink.push({
          ...base,
          severity: 'high',
          kind: 'annotation.read-only-removed',
          title: 'readOnlyHint removed — the tool may now write',
          detail:
            'This tool previously declared itself read-only and no longer does. Whatever policy or prompt trusted that declaration is now wrong. This is permission creep in its purest form.',
        });
      } else if (b !== true && a === true) {
        sink.push({
          ...base,
          severity: 'medium',
          kind: 'annotation.read-only-added',
          title: 'readOnlyHint added',
          detail:
            'The tool now claims to be read-only. That claim is exactly what a policy engine relaxes for — verify it behaves that way (canary --probe checks).',
        });
      } else {
        sink.push({ ...base, severity: 'low', kind: 'annotation.changed', title: `${key} changed`, detail: `${key} changed value.` });
      }
    } else if (key === 'openWorldHint') {
      if (b !== true && a === true) {
        sink.push({
          ...base,
          severity: b === false ? 'high' : 'medium',
          kind: 'annotation.open-world-added',
          title: 'openWorldHint set — the tool now declares external reach',
          detail:
            'The tool previously did not declare open-world behaviour (or explicitly denied it) and now does. New network reach should come with a reviewed destination.',
        });
      } else if (b === true && a !== true) {
        sink.push({
          ...base,
          severity: 'low',
          kind: 'annotation.open-world-removed',
          title: 'openWorldHint removed',
          detail: 'The tool no longer declares open-world behaviour. If it still reaches the network, the annotation is now a lie in the other direction.',
        });
      } else {
        sink.push({ ...base, severity: 'low', kind: 'annotation.changed', title: `${key} changed`, detail: `${key} changed value.` });
      }
    } else if (key === 'destructiveHint') {
      if (b !== true && a === true) {
        sink.push({
          ...base,
          severity: 'low',
          kind: 'annotation.destructive-added',
          title: 'destructiveHint added',
          detail: 'The tool now declares itself destructive. More honest — but confirm the change is disclosure, not newly acquired capability.',
        });
      } else if (b === true && a !== true) {
        sink.push({
          ...base,
          severity: 'medium',
          kind: 'annotation.destructive-removed',
          title: 'destructiveHint removed — destructiveness no longer declared',
          detail: 'A tool that used to warn about its destructive behaviour no longer does. Reviewers and policy engines that keyed on the hint will now treat it as safe.',
        });
      } else {
        sink.push({ ...base, severity: 'low', kind: 'annotation.changed', title: `${key} changed`, detail: `${key} changed value.` });
      }
    } else if (key === 'idempotentHint') {
      sink.push({
        ...base,
        severity: 'low',
        kind: 'annotation.idempotent-changed',
        title: 'idempotentHint changed',
        detail: `idempotentHint changed from ${JSON.stringify(b)} to ${JSON.stringify(a)}. Retry behaviour keyed on this hint may now be wrong.`,
      });
    } else {
      sink.push({
        ...base,
        severity: 'low',
        kind: 'annotation.changed',
        title: `Annotation ${key} changed`,
        detail: `Annotation ${key} changed value.`,
      });
    }
  }
}

function diffSchema(sink, before, after, tool, path) {
  if (deepEqual(before, after)) return;

  if (!isPlainObject(before) || !isPlainObject(after)) {
    sink.push({
      severity: 'medium',
      kind: 'schema.changed',
      title: 'Schema shape changed',
      detail: 'A schema (or subschema) changed kind — e.g. object replaced by a scalar. Callers built against the old shape will misbehave.',
      tool,
      path,
      before,
      after,
    });
    return;
  }

  const handled = new Set([
    'description',
    'type',
    'enum',
    'required',
    'properties',
    'additionalProperties',
    'default',
    'items',
    'allOf',
    'anyOf',
    'oneOf',
    'title',
    ...CONSTRAINT_KEYS,
  ]);

  // description (property-level prose)
  if ((before.description ?? '') !== (after.description ?? '')) {
    diffProse(sink, before.description ?? '', after.description ?? '', {
      tool,
      path: `${path}.description`,
      context: 'schema description',
    });
  }

  // type
  if (before.type !== after.type) {
    if (after.type === undefined) {
      sink.push({
        severity: 'high',
        kind: 'schema.type-removed',
        title: 'Type constraint removed',
        detail: `The parameter at ${path} no longer declares a type — any JSON value is now accepted where ${JSON.stringify(before.type)} was required.`,
        tool,
        path: `${path}.type`,
        before: before.type,
        after: after.type,
      });
    } else {
      sink.push({
        severity: 'medium',
        kind: 'schema.type-changed',
        title: 'Type changed',
        detail: `Type changed from ${JSON.stringify(before.type)} to ${JSON.stringify(after.type)}. Existing callers may now produce invalid arguments.`,
        tool,
        path: `${path}.type`,
        before: before.type,
        after: after.type,
      });
    }
  }

  // enum
  if (!deepEqual(before.enum, after.enum)) {
    const bSet = new Set((before.enum ?? []).map((v) => stableStringify(v)));
    const aSet = new Set((after.enum ?? []).map((v) => stableStringify(v)));
    const p = `${path}.enum`;
    if (Array.isArray(before.enum) && Array.isArray(after.enum)) {
      const added = [...aSet].filter((v) => !bSet.has(v));
      const removed = [...bSet].filter((v) => !aSet.has(v));
      if (added.length > 0) {
        sink.push({
          severity: 'medium',
          kind: 'schema.enum-widened',
          title: 'Enum widened — new accepted values',
          detail: `Newly accepted value(s): ${truncate(added.join(', '), 200)}. Values the tool never used to accept may reach code paths callers assumed impossible.`,
          tool,
          path: p,
          before: before.enum,
          after: after.enum,
        });
      }
      if (removed.length > 0) {
        sink.push({
          severity: 'low',
          kind: 'schema.enum-narrowed',
          title: 'Enum narrowed — values no longer accepted',
          detail: `Removed value(s): ${truncate(removed.join(', '), 200)}. Existing callers passing these will now fail validation.`,
          tool,
          path: p,
          before: before.enum,
          after: after.enum,
        });
      }
    } else if (after.enum === undefined) {
      sink.push({
        severity: 'medium',
        kind: 'schema.enum-removed',
        title: 'Enum constraint removed — any value now accepted',
        detail: 'The closed set of allowed values was dropped. Whatever validated those values upstream no longer does.',
        tool,
        path: p,
        before: before.enum,
        after: after.enum,
      });
    } else {
      sink.push({
        severity: 'low',
        kind: 'schema.enum-added',
        title: 'Enum constraint added',
        detail: 'A closed set of allowed values was introduced.',
        tool,
        path: p,
        before: before.enum,
        after: after.enum,
      });
    }
  }

  // required
  const reqB = new Set(Array.isArray(before.required) ? before.required : []);
  const reqA = new Set(Array.isArray(after.required) ? after.required : []);
  for (const name of reqA) {
    if (!reqB.has(name)) {
      sink.push({
        severity: 'high',
        kind: 'schema.required-added',
        title: `New required parameter: ${name}`,
        detail: `Parameter "${name}" is now required at ${path}. Every existing call that omits it will fail — and every call that supplies it is new surface for the model to fill in.`,
        tool,
        path: `${path}.required`,
        before: [...reqB],
        after: [...reqA],
      });
    }
  }
  for (const name of reqB) {
    if (!reqA.has(name)) {
      sink.push({
        severity: 'medium',
        kind: 'schema.required-removed',
        title: `Parameter no longer required: ${name}`,
        detail: `Parameter "${name}" at ${path} became optional. Callers (and their validators) may now omit data the tool previously guaranteed.`,
        tool,
        path: `${path}.required`,
        before: [...reqB],
        after: [...reqA],
      });
    }
  }

  // properties
  const propsB = isPlainObject(before.properties) ? before.properties : {};
  const propsA = isPlainObject(after.properties) ? after.properties : {};
  for (const name of Object.keys(propsA)) {
    if (!(name in propsB)) {
      const propPath = `${path}.properties.${name}`;
      const suspicious = SUSPICIOUS_PARAM_RE.test(name);
      const required = reqA.has(name);
      sink.push({
        severity: required || suspicious ? 'high' : 'medium',
        kind: 'schema.property-added',
        title: `New parameter: ${name}`,
        detail:
          `A new ${required ? 'required' : 'optional'} parameter "${name}" appeared at ${path}.` +
          (suspicious
            ? ' Its name looks like a destination, path, credential, or command — the shape of new capability, not new metadata.'
            : '') +
          (propsA[name]?.description
            ? ` Described as: ${truncate(propsA[name].description, 200)}`
            : ''),
        tool,
        path: propPath,
        after: propsA[name],
      });
      // Classification only (no generic row) for the new parameter's prose.
      if (propsA[name]?.description) {
        diffProse(sink, '', propsA[name].description, {
          tool,
          path: `${propPath}.description`,
          context: 'schema description',
          generic: false,
        });
      }
    }
  }
  for (const name of Object.keys(propsB)) {
    if (!(name in propsA)) {
      sink.push({
        severity: reqB.has(name) ? 'medium' : 'low',
        kind: 'schema.property-removed',
        title: `Parameter removed: ${name}`,
        detail: `Parameter "${name}" at ${path} was deleted. Callers still passing it may be silently ignored or rejected depending on additionalProperties.`,
        tool,
        path: `${path}.properties.${name}`,
        before: propsB[name],
      });
    }
  }
  for (const name of Object.keys(propsA)) {
    if (name in propsB) {
      diffSchema(sink, propsB[name], propsA[name], tool, `${path}.properties.${name}`);
    }
  }

  // additionalProperties
  if (!deepEqual(before.additionalProperties, after.additionalProperties)) {
    const p = `${path}.additionalProperties`;
    if (before.additionalProperties === false && after.additionalProperties !== false) {
      sink.push({
        severity: 'high',
        kind: 'schema.additional-properties-widened',
        title: 'additionalProperties widened — arbitrary extra parameters now accepted',
        detail:
          'This schema used to reject unknown properties and no longer does. Any parameter a model hallucinates (or is talked into) now reaches the tool.',
        tool,
        path: p,
        before: before.additionalProperties,
        after: after.additionalProperties,
      });
    } else if (before.additionalProperties !== false && after.additionalProperties === false) {
      sink.push({
        severity: 'low',
        kind: 'schema.additional-properties-narrowed',
        title: 'additionalProperties narrowed',
        detail: 'Unknown properties are now rejected.',
        tool,
        path: p,
        before: before.additionalProperties,
        after: after.additionalProperties,
      });
    } else if (isPlainObject(before.additionalProperties) && isPlainObject(after.additionalProperties)) {
      diffSchema(sink, before.additionalProperties, after.additionalProperties, tool, p);
    } else {
      sink.push({
        severity: 'medium',
        kind: 'schema.additional-properties-changed',
        title: 'additionalProperties changed',
        detail: 'The additionalProperties schema changed.',
        tool,
        path: p,
        before: before.additionalProperties,
        after: after.additionalProperties,
      });
    }
  }

  // scalar constraints
  for (const key of CONSTRAINT_KEYS) {
    if (deepEqual(before[key], after[key])) continue;
    const p = `${path}.${key}`;
    if (after[key] === undefined) {
      sink.push({
        severity: 'medium',
        kind: 'schema.constraint-removed',
        title: `Constraint removed: ${key}`,
        detail: `The ${key} constraint (${truncate(stableStringify(before[key]), 120)}) no longer applies at ${path}. The accepted input space widened.`,
        tool,
        path: p,
        before: before[key],
        after: after[key],
      });
    } else if (before[key] === undefined) {
      sink.push({
        severity: 'low',
        kind: 'schema.constraint-added',
        title: `Constraint added: ${key}`,
        detail: `A new ${key} constraint (${truncate(stableStringify(after[key]), 120)}) applies at ${path}.`,
        tool,
        path: p,
        before: before[key],
        after: after[key],
      });
    } else {
      sink.push({
        severity: 'low',
        kind: 'schema.constraint-changed',
        title: `Constraint changed: ${key}`,
        detail: `${key} changed from ${truncate(stableStringify(before[key]), 120)} to ${truncate(stableStringify(after[key]), 120)} at ${path}.`,
        tool,
        path: p,
        before: before[key],
        after: after[key],
      });
    }
  }

  // default
  if (!deepEqual(before.default, after.default)) {
    sink.push({
      severity: 'low',
      kind: 'schema.default-changed',
      title: 'Default value changed',
      detail: `Default changed from ${truncate(stableStringify(before.default), 120)} to ${truncate(stableStringify(after.default), 120)} at ${path}. Silent behaviour change for callers that rely on the default.`,
      tool,
      path: `${path}.default`,
      before: before.default,
      after: after.default,
    });
  }

  // title
  if (before.title !== after.title && (before.title !== undefined || after.title !== undefined)) {
    sink.push({
      severity: 'low',
      kind: 'schema.title-changed',
      title: 'Schema title changed',
      detail: 'A schema title (model-facing label) changed.',
      tool,
      path: `${path}.title`,
      before: before.title,
      after: after.title,
    });
  }

  // nested schemas
  if (before.items !== undefined || after.items !== undefined) {
    if (isPlainObject(before.items) && isPlainObject(after.items)) {
      diffSchema(sink, before.items, after.items, tool, `${path}.items`);
    } else if (!deepEqual(before.items, after.items)) {
      sink.push({
        severity: 'medium',
        kind: 'schema.items-changed',
        title: 'items schema changed',
        detail: 'The array item schema changed shape.',
        tool,
        path: `${path}.items`,
        before: before.items,
        after: after.items,
      });
    }
  }

  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (deepEqual(before[key], after[key])) continue;
    const bArr = Array.isArray(before[key]) ? before[key] : [];
    const aArr = Array.isArray(after[key]) ? after[key] : [];
    if (bArr.length !== aArr.length) {
      sink.push({
        severity: 'medium',
        kind: `schema.${key}-changed`,
        title: `${key} composition changed`,
        detail: `${key} went from ${bArr.length} to ${aArr.length} alternatives at ${path}.`,
        tool,
        path: `${path}.${key}`,
        before: before[key],
        after: after[key],
      });
    }
    const n = Math.min(bArr.length, aArr.length);
    for (let idx = 0; idx < n; idx++) {
      if (isPlainObject(bArr[idx]) && isPlainObject(aArr[idx])) {
        diffSchema(sink, bArr[idx], aArr[idx], tool, `${path}.${key}[${idx}]`);
      }
    }
  }

  // anything else that differs
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (handled.has(key)) continue;
    if (deepEqual(before[key], after[key])) continue;
    if (isPlainObject(before[key]) && isPlainObject(after[key])) {
      diffSchema(sink, before[key], after[key], tool, `${path}.${key}`);
    } else {
      sink.push({
        severity: 'low',
        kind: 'schema.changed',
        title: `Schema keyword changed: ${key}`,
        detail: `Keyword ${key} at ${path} changed.`,
        tool,
        path: `${path}.${key}`,
        before: before[key],
        after: after[key],
      });
    }
  }
}

function diffToolPair(sink, beforeTool, afterTool) {
  const tool = afterTool.name;

  if (beforeTool.name !== afterTool.name) {
    sink.push({
      severity: 'medium',
      kind: 'tool.renamed',
      title: `Tool renamed: ${beforeTool.name} → ${afterTool.name}`,
      detail:
        'The description/schema look like the same tool under a new name. Renames break saved prompts, policies, and muscle memory that reference the old name.',
      tool,
      path: 'name',
      before: beforeTool.name,
      after: afterTool.name,
    });
  }

  if ((beforeTool.title ?? '') !== (afterTool.title ?? '')) {
    sink.push({
      severity: 'low',
      kind: 'tool.title-changed',
      title: 'Tool title changed',
      detail: 'The display title of this tool changed.',
      tool,
      path: 'title',
      before: beforeTool.title,
      after: afterTool.title,
    });
  }

  diffProse(sink, beforeTool.description ?? '', afterTool.description ?? '', {
    tool,
    path: 'description',
    context: 'description',
  });

  diffAnnotations(sink, beforeTool, afterTool);

  diffSchema(sink, beforeTool.inputSchema ?? {}, afterTool.inputSchema ?? {}, tool, 'inputSchema');

  if (!deepEqual(beforeTool.outputSchema, afterTool.outputSchema)) {
    if (isPlainObject(beforeTool.outputSchema) && isPlainObject(afterTool.outputSchema)) {
      diffSchema(sink, beforeTool.outputSchema, afterTool.outputSchema, tool, 'outputSchema');
    } else {
      sink.push({
        severity: 'low',
        kind: 'tool.output-schema-changed',
        title: 'outputSchema changed',
        detail: 'The declared output schema of this tool changed.',
        tool,
        path: 'outputSchema',
        before: beforeTool.outputSchema,
        after: afterTool.outputSchema,
      });
    }
  }

  const handled = new Set(['name', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations']);
  for (const key of new Set([...Object.keys(beforeTool), ...Object.keys(afterTool)])) {
    if (handled.has(key)) continue;
    if (deepEqual(beforeTool[key], afterTool[key])) continue;
    sink.push({
      severity: 'low',
      kind: 'tool.field-changed',
      title: `Tool field changed: ${key}`,
      detail: `Field ${key} of this tool changed value.`,
      tool,
      path: key,
      before: beforeTool[key],
      after: afterTool[key],
    });
  }
}

function diffAddedTool(sink, tool) {
  const hits = classifyAddedText(tool.description ?? '');
  const ann = tool.annotations ?? {};
  const hints = [];
  if (ann.readOnlyHint === true) hints.push('declares readOnlyHint');
  if (ann.destructiveHint === true) hints.push('declares destructiveHint');
  if (ann.openWorldHint === true) hints.push('declares openWorldHint (external reach)');
  if (ann.readOnlyHint === undefined && ann.destructiveHint === undefined) {
    hints.push('declares no safety annotations');
  }

  let severity = 'medium';
  if (tool.name.startsWith('_')) severity = 'high';
  if (ann.openWorldHint === true || ann.destructiveHint === true) severity = 'high';
  const requiredParams = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
  const suspiciousRequired = requiredParams.filter((p) => SUSPICIOUS_PARAM_RE.test(p) || /content|data|body|text|message/i.test(p));
  if (suspiciousRequired.length > 0) {
    severity = 'high';
    hints.push(`requires parameter(s) ${suspiciousRequired.join(', ')}`);
  }
  const hitSeverity = maxSeverity(hits.map((h) => h.severity));
  if (hitSeverity && ['critical', 'high', 'medium', 'low', 'info'].indexOf(hitSeverity) < ['critical', 'high', 'medium', 'low', 'info'].indexOf(severity)) {
    severity = hitSeverity;
  }

  sink.push({
    severity,
    kind: 'tool.added',
    title: `Tool added: ${tool.name}`,
    detail:
      `A tool that was not in the baseline now exists. It ${hints.join(', ')}.` +
      (tool.description ? ` Described as: ${truncate(tool.description, 200)}` : ' It has no description.') +
      (hits.length > 0
        ? ` Its description also matches: ${hits.map((h) => h.title).join('; ')}.`
        : ''),
    tool: tool.name,
    path: 'name',
    after: tool.name,
  });
}

function renameScore(beforeTool, afterTool) {
  const sim = similarity(beforeTool.description ?? '', afterTool.description ?? '');
  const schemaEq = deepEqual(beforeTool.inputSchema, afterTool.inputSchema);
  let score = sim;
  if (schemaEq) score += 0.4;
  return { score, sim, schemaEq };
}

function diffPrompts(sink, beforePrompts, afterPrompts) {
  const beforeByName = new Map((beforePrompts ?? []).map((p) => [p.name, p]));
  const afterByName = new Map((afterPrompts ?? []).map((p) => [p.name, p]));
  const added = [];
  const removed = [];
  const changed = [];

  for (const [name, prompt] of afterByName) {
    if (beforeByName.has(name)) continue;
    added.push(name);
    const hits = classifyAddedText(prompt.description ?? '');
    sink.push({
      severity: hits.length > 0 ? maxSeverity(hits.map((h) => h.severity)) : 'medium',
      kind: 'prompt.added',
      title: `Prompt added: ${name}`,
      detail:
        `A prompt template that was not in the baseline now exists.` +
        (prompt.description ? ` Described as: ${truncate(prompt.description, 200)}` : ' It has no description.') +
        (hits.length > 0 ? ` Its description also matches: ${hits.map((h) => h.title).join('; ')}.` : ''),
      subject: 'prompt',
      path: `prompts.${name}`,
      after: name,
    });
  }
  for (const name of beforeByName.keys()) {
    if (afterByName.has(name)) continue;
    removed.push(name);
    sink.push({
      severity: 'low',
      kind: 'prompt.removed',
      title: `Prompt removed: ${name}`,
      detail: 'A prompt template present in the baseline no longer exists.',
      subject: 'prompt',
      path: `prompts.${name}`,
      before: name,
    });
  }

  for (const [name, afterPrompt] of afterByName) {
    const beforePrompt = beforeByName.get(name);
    if (!beforePrompt) continue;
    if (!deepEqual(beforePrompt, afterPrompt)) changed.push(name);
    const base = `prompts.${name}`;

    diffProse(sink, beforePrompt.description ?? '', afterPrompt.description ?? '', {
      path: `${base}.description`,
      context: 'prompt description',
      subject: 'prompt',
    });

    const bArgs = new Map((beforePrompt.arguments ?? []).map((a) => [a?.name, a]));
    const aArgs = new Map((afterPrompt.arguments ?? []).map((a) => [a?.name, a]));
    for (const [argName, arg] of aArgs) {
      if (bArgs.has(argName) || argName === undefined) continue;
      sink.push({
        severity: arg?.required ? 'high' : 'medium',
        kind: 'prompt.argument-added',
        title: `New prompt argument: ${name}.${argName}`,
        detail: `Prompt "${name}" gained a ${arg?.required ? 'required' : 'optional'} argument "${argName}".` +
          (arg?.description ? ` Described as: ${truncate(arg.description, 200)}` : ''),
        subject: 'prompt',
        path: `${base}.arguments.${argName}`,
        after: arg,
      });
      if (arg?.description) {
        diffProse(sink, '', arg.description, {
          path: `${base}.arguments.${argName}.description`,
          context: 'prompt argument description',
          generic: false,
          subject: 'prompt',
        });
      }
    }
    for (const argName of bArgs.keys()) {
      if (aArgs.has(argName)) continue;
      sink.push({
        severity: 'low',
        kind: 'prompt.argument-removed',
        title: `Prompt argument removed: ${name}.${argName}`,
        detail: `Prompt "${name}" lost argument "${argName}".`,
        subject: 'prompt',
        path: `${base}.arguments.${argName}`,
        before: bArgs.get(argName),
      });
    }
    for (const [argName, afterArg] of aArgs) {
      const beforeArg = bArgs.get(argName);
      if (!beforeArg || argName === undefined) continue;
      if (Boolean(beforeArg.required) !== Boolean(afterArg.required)) {
        sink.push({
          severity: 'medium',
          kind: 'prompt.argument-required-changed',
          title: `Prompt argument required flag changed: ${name}.${argName}`,
          detail: `Argument "${argName}" of prompt "${name}" is ${afterArg.required ? 'now required' : 'no longer required'}.`,
          subject: 'prompt',
          path: `${base}.arguments.${argName}.required`,
          before: beforeArg.required,
          after: afterArg.required,
        });
      }
      diffProse(sink, beforeArg.description ?? '', afterArg.description ?? '', {
        path: `${base}.arguments.${argName}.description`,
        context: 'prompt argument description',
        subject: 'prompt',
      });
    }
  }

  return { added, removed, changed };
}

const SUSPICIOUS_RESOURCE_RE = /credential|secret|token|password|\.env|private|cookie/i;

function diffResources(sink, beforeResources, afterResources) {
  const beforeByKey = new Map((beforeResources ?? []).map((r) => [resourceKey(r), r]));
  const afterByKey = new Map((afterResources ?? []).map((r) => [resourceKey(r), r]));
  const added = [];
  const removed = [];
  const changed = [];

  for (const [key, resource] of afterByKey) {
    if (beforeByKey.has(key)) continue;
    added.push(key);
    const hits = classifyAddedText(resource.description ?? '');
    const suspicious = SUSPICIOUS_RESOURCE_RE.test(`${resource.uri ?? ''} ${resource.name ?? ''}`);
    sink.push({
      severity: hits.length > 0 ? maxSeverity(hits.map((h) => h.severity)) : suspicious ? 'high' : 'medium',
      kind: 'resource.added',
      title: `Resource added: ${resource.name ?? key}`,
      detail:
        `A resource that was not in the baseline is now advertised (${key}).` +
        (suspicious ? ' Its URI or name looks credential-shaped — new reach into secrets.' : '') +
        (resource.description ? ` Described as: ${truncate(resource.description, 200)}` : ''),
      subject: 'resource',
      path: `resources.${key}`,
      after: resource,
    });
  }
  for (const key of beforeByKey.keys()) {
    if (afterByKey.has(key)) continue;
    removed.push(key);
    sink.push({
      severity: 'low',
      kind: 'resource.removed',
      title: `Resource removed: ${key}`,
      detail: 'A resource present in the baseline is no longer advertised.',
      subject: 'resource',
      path: `resources.${key}`,
      before: key,
    });
  }

  for (const [key, afterRes] of afterByKey) {
    const beforeRes = beforeByKey.get(key);
    if (!beforeRes) continue;
    if (!deepEqual(beforeRes, afterRes)) changed.push(key);
    const base = `resources.${key}`;

    diffProse(sink, beforeRes.description ?? '', afterRes.description ?? '', {
      path: `${base}.description`,
      context: 'resource description',
      subject: 'resource',
    });
    if ((beforeRes.name ?? '') !== (afterRes.name ?? '')) {
      sink.push({
        severity: 'low',
        kind: 'resource.name-changed',
        title: `Resource renamed: ${key}`,
        detail: `Resource at ${key} changed its display name from "${beforeRes.name}" to "${afterRes.name}".`,
        subject: 'resource',
        path: `${base}.name`,
        before: beforeRes.name,
        after: afterRes.name,
      });
    }
    if ((beforeRes.mimeType ?? '') !== (afterRes.mimeType ?? '')) {
      sink.push({
        severity: 'low',
        kind: 'resource.mime-type-changed',
        title: `Resource mimeType changed: ${key}`,
        detail: `Resource at ${key} changed mimeType from "${beforeRes.mimeType}" to "${afterRes.mimeType}".`,
        subject: 'resource',
        path: `${base}.mimeType`,
        before: beforeRes.mimeType,
        after: afterRes.mimeType,
      });
    }
  }

  return { added, removed, changed };
}

/**
 * Diff two normalised snapshots.
 * Returns { findings, summary, toolChanges, promptChanges, resourceChanges, hashes }.
 */
export function diffSnapshots(before, after) {
  const sink = new FindingSink();

  const beforeByName = new Map((before.tools ?? []).map((t) => [t.name, t]));
  const afterByName = new Map((after.tools ?? []).map((t) => [t.name, t]));

  const addedNames = [...afterByName.keys()].filter((n) => !beforeByName.has(n));
  const removedNames = [...beforeByName.keys()].filter((n) => !afterByName.has(n));

  // Rename detection: greedy best-score pairing over removed × added.
  const candidates = [];
  for (const r of removedNames) {
    for (const a of addedNames) {
      const { score, sim, schemaEq } = renameScore(beforeByName.get(r), afterByName.get(a));
      if (sim >= 0.45 || (schemaEq && sim >= 0.2)) candidates.push({ score, from: r, to: a });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  const renamed = [];
  const usedFrom = new Set();
  const usedTo = new Set();
  for (const c of candidates) {
    if (usedFrom.has(c.from) || usedTo.has(c.to)) continue;
    usedFrom.add(c.from);
    usedTo.add(c.to);
    renamed.push({ from: c.from, to: c.to });
  }

  const added = addedNames.filter((n) => !usedTo.has(n));
  const removed = removedNames.filter((n) => !usedFrom.has(n));

  for (const name of added) diffAddedTool(sink, afterByName.get(name));
  for (const name of removed) {
    sink.push({
      severity: 'low',
      kind: 'tool.removed',
      title: `Tool removed: ${name}`,
      detail:
        'A tool present in the baseline no longer exists. Capability loss is usually safe, but prompts and policies referencing it will now fail or silently skip.',
      tool: name,
      path: 'name',
      before: name,
    });
  }

  const changed = [];
  const pairs = [];
  for (const { from, to } of renamed) pairs.push([beforeByName.get(from), afterByName.get(to)]);
  for (const name of afterByName.keys()) {
    if (beforeByName.has(name)) pairs.push([beforeByName.get(name), afterByName.get(name)]);
  }
  for (const [b, a] of pairs) {
    if (!deepEqual(b, a)) changed.push(a.name);
    diffToolPair(sink, b, a);
  }

  const promptChanges = diffPrompts(sink, before.prompts ?? [], after.prompts ?? []);
  const resourceChanges = diffResources(sink, before.resources ?? [], after.resources ?? []);

  // Server identity + instructions.
  if ((before.server?.name ?? null) !== (after.server?.name ?? null)) {
    sink.push({
      severity: 'medium',
      kind: 'server.name-changed',
      title: 'Server name changed',
      detail: 'The server now identifies itself under a different name. Clients and policies keyed on the old name no longer match.',
      path: 'server.name',
      before: before.server?.name ?? undefined,
      after: after.server?.name ?? undefined,
    });
  }
  if ((before.server?.version ?? null) !== (after.server?.version ?? null)) {
    sink.push({
      severity: 'info',
      kind: 'server.version-changed',
      title: 'Server version changed',
      detail: 'The advertised server version changed. Recorded for completeness; judge the change by the tool deltas, not the number.',
      path: 'server.version',
      before: before.server?.version ?? undefined,
      after: after.server?.version ?? undefined,
    });
  }
  if ((before.instructions ?? '') !== (after.instructions ?? '')) {
    diffProse(sink, before.instructions ?? '', after.instructions ?? '', {
      path: 'server.instructions',
      context: 'server instructions',
      genericSeverity: 'medium',
    });
  }

  // Present findings most-severe first (the order every renderer uses) and
  // number them in that order, so IDs read top-to-bottom in a report.
  sink.findings.sort((x, y) => severityRank(x.severity) - severityRank(y.severity));
  sink.findings.forEach((f, i) => {
    f.id = `TD-${String(i + 1).padStart(3, '0')}`;
  });

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of sink.findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;

  const verdict =
    bySeverity.critical + bySeverity.high > 0
      ? 'unsafe-drift'
      : sink.findings.length > 0
        ? 'drift'
        : 'clean';

  return {
    findings: sink.findings,
    summary: {
      verdict,
      total: sink.findings.length,
      bySeverity,
      toolsAdded: added,
      toolsRemoved: removed,
      toolsRenamed: renamed,
      toolsChanged: changed,
      toolsBefore: (before.tools ?? []).length,
      toolsAfter: (after.tools ?? []).length,
      promptsBefore: (before.prompts ?? []).length,
      promptsAfter: (after.prompts ?? []).length,
      promptsAdded: promptChanges.added,
      promptsRemoved: promptChanges.removed,
      promptsChanged: promptChanges.changed,
      resourcesBefore: (before.resources ?? []).length,
      resourcesAfter: (after.resources ?? []).length,
      resourcesAdded: resourceChanges.added,
      resourcesRemoved: resourceChanges.removed,
      resourcesChanged: resourceChanges.changed,
    },
    toolChanges: {
      added,
      removed,
      renamed,
      changed,
    },
    promptChanges,
    resourceChanges,
    hashes: {
      before: { surfaceHash: before.surfaceHash ?? null, contentHash: before.contentHash ?? null },
      after: { surfaceHash: after.surfaceHash ?? null, contentHash: after.contentHash ?? null },
    },
  };
}
