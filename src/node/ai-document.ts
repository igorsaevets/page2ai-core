// P2A-091 (found in Page2AI T297, fixed in 0.4.37): a server may answer a page request with a document it labels as
// written for AI clients, not with the page a person sees. docs.jina.ai answers any client that is not a browser
// (core's User-Agent, curl) with a text/plain «meta-prompt» that addresses the AI reading it («You are an AI engineer
// designed to help users use Jina AI ...», «You must use the Jina APIs») and a browser with its HTML API reference.
// Its text answer carries `X-Human-Access: not-intended`, `X-Content-Audience: llm` and
// `X-Content-Type: llm-instruction`, and no `Vary: User-Agent` (measured 2026-12-07, Page2AI T368). Core cannot see
// what a browser would get without claiming to be one (DECISIONS T227, T338), so it acts on what the server says about
// its own answer: a text answer to a page address that the server labels as meant for AI clients is not the page
// (BL-49: page2ai returns only the page, never a copy written for AI clients).
//
// Only these three headers are read, the ones measured; no standard header says «for AI clients only». The HTML page
// of docs.jina.ai carries `X-Content-Audience` and `X-Content-Type` as well, so a caller reads the labels on a text
// answer only, never on HTML. This module imports nothing (a vitest setup file may load it, E-1205).

/** The response headers read for an audience label, lower case. */
export const AUDIENCE_HEADERS = ['x-human-access', 'x-content-audience', 'x-content-type'] as const;

// `X-Human-Access: not-intended` (docs.jina.ai), and the plain refusals a server might write instead.
const NOT_FOR_PEOPLE = /^\s*(?:not[-_ ]?(?:intended|allowed|permitted|for[-_ ]humans?)|no|none|false|denied)\s*(?:[;,.]|$)/i;
// An audience of AI clients (`llm`, `LLMs`, `ai-agents`, `bots`), unless the value names people too (`humans, llm`).
const AI_AUDIENCE = /\b(?:llms?|ai|agents?|bots?|machines?)\b/i;
const PEOPLE_AUDIENCE = /\b(?:humans?|people|persons?|users?|readers?|everyone|all|public)\b/i;
// A content kind that names AI clients (`llm-instruction`); a media type there (`text/plain`) names none.
const AI_KIND = /\b(?:llms?|ai|agents?)\b/i;

const clip = (v: string): string => v.trim().slice(0, 100);

/**
 * The labels by which a server says its answer is written for AI clients, as `Name: value` strings in the order of
 * AUDIENCE_HEADERS (the value trimmed and cut at 100 characters); empty when there is none.
 */
export const aiAudienceLabels = (get: (name: string) => string | null | undefined): string[] => {
  const labels: string[] = [];
  const human = get('x-human-access');
  if (human && NOT_FOR_PEOPLE.test(human)) labels.push(`X-Human-Access: ${clip(human)}`);
  const audience = get('x-content-audience');
  if (audience && AI_AUDIENCE.test(audience) && !PEOPLE_AUDIENCE.test(audience)) {
    labels.push(`X-Content-Audience: ${clip(audience)}`);
  }
  const kind = get('x-content-type');
  if (kind && AI_KIND.test(kind)) labels.push(`X-Content-Type: ${clip(kind)}`);
  return labels;
};
