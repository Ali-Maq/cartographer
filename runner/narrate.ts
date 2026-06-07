// Cartographer — narration + TTS helpers
// ----------------------------------------------------------------------------
// Two pure-ish functions used by narrator.ts (and reusable from anywhere):
//
//   narrate(ev) -> string : turn a structural change_event row (plus optional
//                           graph context) into ONE terse spoken sentence via
//                           Gemini. We import the shared LLM gateway from the
//                           panel ai-runner so we get the same multi-provider
//                           plumbing (and the same GEMINI_API_KEY) for free.
//
//   tts(text)   -> Buffer : synthesize speech with Azure's gpt-4o-mini-tts and
//                           return the raw mp3 bytes. Throws on HTTP error so
//                           the caller can fall back to "no audio" gracefully.
//
// Both are defensive: a missing key / network blip never throws out of
// narrate() (it returns a sensible deterministic fallback sentence instead),
// because the live demo must keep flowing even when an API is down.

import { generate } from './llm';

// The fields we actually read off a change_event row. Kept structural (not the
// generated Row type) so this file has zero binding imports and can be unit
// tested with a plain object.
export type ChangeEventLike = {
  id?: bigint;
  kind: string;                 // 'add' | 'modify' | 'delete' | 'rename' | ...
  nodeKey?: string | null;
  edgeKey?: string | null;
  summary: string;              // human/ingestor summary, e.g. "added function foo to api.ts"
  diffStat?: string | null;     // e.g. "+12 -3"
  actorName?: string | null;    // who made the change (agent / human label)
  structural?: boolean;
};

// Optional surrounding graph facts the narrator can pass in to make the
// sentence concrete (label/kind of the touched node, what it connects to).
export type NarrateContext = {
  nodeLabel?: string;
  nodeKind?: string;            // 'function' | 'class' | 'file' | 'module' | 'import' | ...
  nodeLang?: string;
  edgeKind?: string;            // 'imports' | 'calls' | 'extends' | ...
  edgeSrcLabel?: string;
  edgeDstLabel?: string;
  domain?: string;              // the cluster/domain this lives in, if known
};

const SYSTEM =
  'one terse sentence <=18 words describing the architecture change. ' +
  'Speak like a live narrator of a software system evolving: plain English, ' +
  'present tense, no markdown, no quotes, no code fences, no file extensions ' +
  'spoken as symbols. Name the thing that changed and why it matters ' +
  'structurally (a new connection, a removed dependency, a growing module). ' +
  'Never exceed one sentence.';

/**
 * Produce a single narration sentence for a structural change event.
 * Always resolves to a non-empty string; on any LLM failure it returns a
 * deterministic fallback derived from the event summary.
 */
export async function narrate(
  ev: ChangeEventLike,
  ctx: NarrateContext = {}
): Promise<string> {
  const facts = buildFacts(ev, ctx);
  try {
    const res = await generate({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      system: SYSTEM,
      messages: [{ role: 'user', content: facts }],
      temperature: 0.4,
      maxOutputTokens: 64,
    });
    const line = clean(res.text);
    return line || fallback(ev, ctx);
  } catch (e) {
    console.error('[narrate] LLM failed, using fallback:', (e as any)?.message ?? e);
    return fallback(ev, ctx);
  }
}

// The structured-but-plain prompt body the model sees. We hand it the raw
// facts and let it phrase them, rather than templating English ourselves.
function buildFacts(ev: ChangeEventLike, ctx: NarrateContext): string {
  const lines: string[] = [];
  lines.push(`change kind: ${ev.kind}`);
  if (ev.actorName) lines.push(`made by: ${ev.actorName}`);
  if (ctx.nodeKind || ctx.nodeLabel) {
    lines.push(
      `target node: ${[ctx.nodeKind, ctx.nodeLabel].filter(Boolean).join(' ')}` +
        (ctx.nodeLang ? ` (${ctx.nodeLang})` : '')
    );
  } else if (ev.nodeKey) {
    lines.push(`target node: ${ev.nodeKey}`);
  }
  if (ev.edgeKey || ctx.edgeKind) {
    const rel =
      ctx.edgeSrcLabel && ctx.edgeDstLabel
        ? `${ctx.edgeSrcLabel} ${ctx.edgeKind ?? 'connects to'} ${ctx.edgeDstLabel}`
        : (ev.edgeKey ?? ctx.edgeKind ?? '');
    if (rel) lines.push(`relationship: ${rel}`);
  }
  if (ctx.domain) lines.push(`area / domain: ${ctx.domain}`);
  if (ev.diffStat) lines.push(`diff: ${ev.diffStat}`);
  if (ev.summary) lines.push(`summary: ${ev.summary}`);
  lines.push(
    'Write the one-sentence narration now (<=18 words, no quotes, no trailing period optional).'
  );
  return lines.join('\n');
}

// Deterministic, always-available sentence when the LLM is unreachable.
function fallback(ev: ChangeEventLike, ctx: NarrateContext): string {
  const verb =
    ev.kind === 'add'
      ? 'added'
      : ev.kind === 'delete'
        ? 'removed'
        : ev.kind === 'rename'
          ? 'renamed'
          : 'changed';
  const what =
    ctx.nodeLabel ??
    (ctx.edgeSrcLabel && ctx.edgeDstLabel
      ? `the ${ctx.edgeKind ?? 'link'} between ${ctx.edgeSrcLabel} and ${ctx.edgeDstLabel}`
      : ev.nodeKey ?? ev.edgeKey ?? 'the structure');
  const kind = ctx.nodeKind ? `${ctx.nodeKind} ` : '';
  const base = `${capitalize(ev.actorName ?? 'Someone')} ${verb} ${kind}${what}.`;
  // Prefer the (already short) summary if we have one and it's tight enough.
  if (ev.summary && ev.summary.length <= 90) return capitalize(ev.summary.replace(/\s+/g, ' ').trim());
  return base;
}

// Strip markdown / quotes / fences and collapse to a single line.
function clean(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_#>]/g, '')
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .split('\n')[0]
    .trim();
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ---------------------------------------------------------------------------
// Azure gpt-4o-mini-tts -> mp3 bytes
// ---------------------------------------------------------------------------

const AZURE_TTS_HOST =
  process.env.AZURE_OPENAI_HOST ??
  'https://aif-shajam-ari-nonprod-eus2-01.cognitiveservices.azure.com';
const AZURE_TTS_API_VERSION =
  process.env.AZURE_TTS_API_VERSION ?? '2025-03-01-preview';
const AZURE_TTS_DEPLOYMENT =
  process.env.AZURE_TTS_DEPLOYMENT ?? 'gpt-4o-mini-tts';
const AZURE_TTS_VOICE = process.env.AZURE_TTS_VOICE ?? 'alloy';

/**
 * Synthesize `text` to speech and return mp3 bytes.
 * Throws on missing key or non-2xx response so callers can decide to skip audio.
 */
export async function tts(text: string): Promise<Buffer> {
  const key = process.env.AZURE_API_KEY;
  if (!key) throw new Error('AZURE_API_KEY not set (cannot synthesize speech)');
  const input = (text ?? '').trim();
  if (!input) throw new Error('tts: empty input text');

  const url =
    `${AZURE_TTS_HOST}/openai/deployments/${AZURE_TTS_DEPLOYMENT}` +
    `/audio/speech?api-version=${AZURE_TTS_API_VERSION}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-key': key },
    body: JSON.stringify({
      model: AZURE_TTS_DEPLOYMENT,
      input,
      voice: AZURE_TTS_VOICE,
      response_format: 'mp3',
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`azure tts ${res.status}: ${body.slice(0, 300)}`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}
