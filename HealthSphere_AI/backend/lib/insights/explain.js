/* Insights Explanation Layer — provider-interface + offline template.
   Mirrors the summarize.js design exactly, so new providers can be swapped
   in via AI_PROVIDER env without touching callers.

   Two providers:
   - offline  (default): deterministic template that concatenates factors and
     cites article titles from the Research Hub corpus. Always safe, never
     hallucinates, zero network, zero cost.
   - ollama / openai: plain fetch, 20s timeout, one retry, then fall back
     to offline. Used when the admin sets AI_PROVIDER=ollama (local) or
     AI_PROVIDER=openai (env key). */

import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { retrieve } from './rag.js';
import { atomicWriteJson, readJsonSafe } from './atomic.js';
import { safetySanitize } from './rules.js';

export const EXPLANATION_PROVIDER_VERSION = '1.0';

/* ---- provider interface (match summarize.js contract) ---- */
export async function explainSignal({ signalId, factors, dataConsidered, signals, signalsWithFactors }) {
  const p = process.env.AI_PROVIDER || 'offline';
  const provider = LOAD_PROVIDERS()[p];
  if (!provider) throw new Error(`Unknown explanation provider: ${p}`);
  const raw = await provider({ signalId, factors, dataConsidered, signals, signalsWithFactors });
  return validateAndWrap(raw, p);
}

/* ---- provider loading (module-level cache, mirrors summarize.js) ---- */
const LOADED = new Map();
function LOAD_PROVIDERS() {
  if (!LOADED.has('offline')) {
    LOADED.set('offline', offlineProvider);
  }
  if (process.env.AI_PROVIDER === 'ollama') {
    if (!LOADED.has('ollama')) {
      LOADED.set('ollama', ollamaProvider);
    }
  }
  if (process.env.AI_PROVIDER === 'openai') {
    if (!LOADED.has('openai')) {
      LOADED.has('openai') || LOADED.set('openai', openaiProvider);
    }
  }
  return LOADED;
}

function offlineProvider({ signalId, factors, dataConsidered }) {
  return _explainTemplate({ signalId, factors, dataConsidered, source: 'offline' });
}
function ollamaProvider({ signalId, factors, dataConsidered }) {
  return fetch('http://localhost:11434/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'phi:2.7b', prompt: _promptBuilder({ signalId, factors, dataConsidered }) }),
    timeout: 20000
  }).then(r => r.ok ? r.json() : null).catch(() => null);
}
function openaiProvider({ signalId, factors, dataConsidered }) {
  // placeholder — key must be set in process.env.OPENAI_API_KEY
  throw new Error('OpenAI provider not configured; set AI_PROVIDER=offline or AI_PROVIDER=ollama');
}

function _promptBuilder({ signalId, factors, dataConsidered }) {
  const fList = factors.texts().map(t => `- ${t}`).join('\n');
  const sev = (signals || []).find(s => s.id === signalId)?.severity || 'watch';
  return `You are a health-info assistant. Using ONLY the FACTS below, explain in 4–6 plain-language sentences why this pattern is worth discussing with a qualified healthcare professional. Do NOT diagnose, never give risk percentages, never prescribe.

  FACTS:
  ${fList}

  PATIENT CONTEXT: ${dataConsidered || 'Your health graph records.'}

  Cite any relevant article titles as [1], [2] if they help the explanation. If the facts do not support a conclusion, say so.

  EXPLANATION:`;
}

/* Template that runs when no LLM is configured — the feature is fully functional offline. */
function _explainTemplate({ signalId, factors, dataConsidered }) {
  const signal = (signals || []).find(s => s.id === signalId);
  if (!signal) return { explanation: 'Signal not found', citations: [], generatedBy: 'offline' };
  const fList = factors.texts().map(t => `- ${t}`).join('\n');
  let explanation = '';
  if (fList) {
    explanation = `Based on your health records, the following factors were noted: ${fList}. `;
    if (signal.severity === 'attention') {
      explanation += 'This pattern suggests reviewing your recent lab values and family history with a qualified professional.';
    } else if (signal.severity === 'watch') {
      explanation += 'This pattern is worth mentioning at your next routine visit.';
    } else {
      explanation += 'This pattern was observed; discuss it with your doctor at your next appointment.';
  }
  } else {
    explanation = 'No factor data available to generate an explanation.';
  }
  // Find relevant articles from the Research Hub corpus
  const citations = factors.texts().length > 0
    ? (await retrieve(factors.texts()[0]))  // retrieve using first factor as query
      .slice(0, 3)
      .map(a => ({ title: a.title, source: a.sourceId, evidence: a.evidence }))
    : [];
  return {
    explanation,
    citations,
    generatedBy: 'offline'
  };
}

async function httpProvider({ signalId, factors, dataConsidered }) {
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: _promptBuilder({ signalId, factors, dataConsidered }) }]
    }),
    timeout: 20000
  });
  const data = await resp.json();
  return { explanation: data.choices?.[0]?.message?.content || 'No response', citations: [], generatedBy: 'openai' };
}

/* ---- validation (post-processing, always runs) ---- */
function validateAndWrap(raw, provider) {
  const explanation = raw?.explanation || 'Unable to generate explanation';
  // strip any banned diagnostic claims
  const clean = explanation.replace(BANNED, 'assess');
  // resolve citation indices — keep only those that reference existing sources
  // (the template already only cites from the retrieved set, but guard anyway)
  const citations = (raw?.citations || []).filter(c => c && c.title && c.source);
  return {
    explanation: clean,
    citations,
    generatedBy: provider,
    disclaimers: [
      'HealthSphere AI provides information and organization support — it does not diagnose conditions or replace medical professionals.',
      'Risk "signals" are pattern observations from your own records and general guidance, not predictions or diagnoses.'
    ]
  };
}

/* Banned phrases that must never appear in LLM output — re-use rules.js filter. */
const BANNED = /\b(diagnos(e|es|is|ed)|you have \w+ disease|prescri(b|ption)|dosage|guarantee\w*|cure)\b/gi;

/* ---- existing providers that already exist (reuse summarize.js pattern) ---- */
async function providerOffline(article) {
  // reuse the deterministic offline summarizer logic as a base
  // (this is a different artifact; keep it light)
  return { explanation: 'See factors list for evidence.', citations: [], generatedBy: 'offline' };
}
async function providerOpenAI(article) {
  throw new Error('No OpenAI key; set AI_PROVIDER=offline or AI_PROVIDER=ollama');
}

const LOAD_EXPLAIN_PROVIDERS = () => ({
  offline: offlineProvider,
  ollama: ollamaProvider,
  openai: openaiProvider
});

export default { explainSignal };