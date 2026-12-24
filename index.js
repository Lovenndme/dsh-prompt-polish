/**
 * Host half of the prompt-polish bundle.
 *
 * The Client button in the composer asks for one rewrite through the `polish`
 * human command: the draft arrives as the command's raw input, the Host
 * streams one auxiliary model request on the Session's current route, and the
 * settled text travels back as the command result. No model turn is opened and
 * the Client renders no command row, so a rewrite never enters the conversation.
 */

/** Command name without the leading slash. */
const COMMAND_NAME = 'polish'

/** Longest draft accepted for one rewrite, in UTF-16 characters. */
const MAX_DRAFT_CHARS = 24000

/** Output-token cap for the auxiliary rewrite request. */
const MAX_POLISH_TOKENS = 4096

/**
 * Rewrite instructions. The polish is deliberately light: it only makes the
 * user's own natural-language draft clearer and a little more specific, and
 * answers in plain prose rather than a Markdown-structured specification.
 */
const POLISH_INSTRUCTIONS = `You lightly polish a rough draft that the user wrote for a DeepSeek Harness (DSH) coding agent.

# What to change
- Make the draft clearer and only a little more specific: smooth awkward or ambiguous wording, put the user's own thoughts in a natural order, and spell out details that the draft already implies.
- Stay within the user's intent and scope. Do not add new requirements, constraints, acceptance criteria, steps, examples, technologies, file names, tool names, or "best practice" checklists that the user did not ask for. Never turn a small request into a large specification.
- If the draft is already clear, make only minimal wording fixes. Prefer roughly the same length as the draft, at most a little longer; never pad.
- Keep every fact exactly as given: paths, file names, commands, flags, URLs, numbers, names, and code. Never invent anything the user did not supply.
- Write in the draft's own language and in the user's own voice (keep first person when the draft is first person).

# Format
- Output plain, natural prose only: the refined message the user could have typed themselves, as one message or a few short paragraphs.
- No Markdown at all: no headings, no bullet or numbered lists, no bold or italic markers, no tables, no blockquotes, no horizontal rules, and no code fences. Keep any code, commands, paths, or quoted text that already appear in the draft as they were.
- Output only the refined draft. No greeting, title, preamble, explanation, commentary, or closing remark.
- Never emit angle-bracket placeholders such as <placeholder>; when a detail is unknown, leave it out rather than inventing or marking it.`

/** Human-readable command summary shown in the slash catalog. */
const COMMAND_DESCRIPTION =
  'Rewrite the composer draft into a ready-to-run DSH prompt with the session model.'

/**
 * Register the command that the composer button calls.
 * @param ctx - plugin Context carrying the command registry and the LLM service.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: COMMAND_DESCRIPTION,
    // Declaring input keeps `/polish <text>` a claimed command instead of an
    // ordinary message that would reach the agent.
    input: { hint: 'draft to polish' },
    // The draft is user content the rewrite replaces; keep one copy in the log at most.
    recordInput: false,
    handler: (invocation) => polish(ctx, invocation),
  }), 'prompt-polish: command')
}

/** Services this plugin cannot run without. */
export const inject = ['commands', 'llm']

/**
 * Rewrite one draft through the Session's current model route.
 * @param ctx - plugin Context carrying the LLM service.
 * @param invocation - command invocation carrying the draft, the Agent, and cancellation.
 * @returns the settled command result.
 */
async function polish(ctx, invocation) {
  const draft = stripSeparator(invocation.rawInput)
  if (draft.trim() === '') {
    return { kind: 'error', text: 'The composer draft is empty, so there is nothing to polish.' }
  }
  if (draft.length > MAX_DRAFT_CHARS) {
    return { kind: 'error', text: `The draft is longer than ${MAX_DRAFT_CHARS} characters, which this rewrite does not accept.` }
  }
  const route = resolveRoute(ctx, invocation.agent)
  if (route === undefined) {
    return { kind: 'error', text: 'No model route is available for this session, so the draft was not polished.' }
  }
  const signal = invocation.signal
  let text = ''
  try {
    const request = {
      provider: route.provider,
      model: route.model,
      maxTokens: MAX_POLISH_TOKENS,
      system: POLISH_INSTRUCTIONS,
      messages: [{ role: 'user', content: [{ type: 'text', text: draft }] }],
      signal,
    }
    const sessionId = invocation.agent?.session?.id
    if (sessionId !== undefined) request.sessionId = sessionId
    for await (const chunk of ctx.llm.stream(request)) {
      if (chunk.type === 'text-delta') {
        text += chunk.text
      } else if (chunk.type === 'block-end' && text === '' && chunk.block?.type === 'text') {
        text = chunk.block.text
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason?.kind === 'max-tokens') {
          return {
            kind: 'error',
            text: 'The rewrite hit its output limit, so it may be incomplete; the draft was left unchanged.',
          }
        }
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
          if (reason.kind === 'aborted' && signal?.aborted === true) {
            return { kind: 'error', text: 'The rewrite was cancelled.' }
          }
          return { kind: 'error', text: polishFailure(route, reason.failure?.message) }
        }
      }
    }
  } catch (error) {
    if (signal?.aborted === true) return { kind: 'error', text: 'The rewrite was cancelled.' }
    return { kind: 'error', text: polishFailure(route, error instanceof Error ? error.message : '') }
  }
  const cleaned = unwrapFence(text).trim()
  if (cleaned === '') {
    return { kind: 'error', text: 'The model returned an empty rewrite, so the draft was left unchanged.' }
  }
  return { kind: 'success', text: cleaned }
}

/**
 * Resolve the route the Session currently uses.
 * @param ctx - plugin Context for the default-selection fallback.
 * @param agent - receiving Agent, or undefined outside an Agent scope.
 * @returns the provider and model to call, or undefined when none is known.
 */
function resolveRoute(ctx, agent) {
  const current = agent?.model?.current?.()
  if (typeof current?.provider === 'string' && typeof current.model === 'string') {
    return { provider: current.provider, model: current.model }
  }
  const header = agent?.session?.requestHeader?.()?.config
  if (typeof header?.provider === 'string' && typeof header.model === 'string') {
    return { provider: header.provider, model: header.model }
  }
  const fallback = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (typeof fallback?.provider === 'string' && typeof fallback.model === 'string') {
    return { provider: fallback.provider, model: fallback.model }
  }
  return undefined
}

/**
 * Drop the single separator the parser retains after the command name while
 * preserving any indentation the draft itself starts with.
 * @param rawInput - text following the command name.
 * @returns the draft.
 */
function stripSeparator(rawInput) {
  if (typeof rawInput !== 'string') return ''
  const text = rawInput.startsWith(' ') ? rawInput.slice(1) : rawInput
  return text.replace(/\s+$/u, '')
}

/**
 * Unwrap a rewrite the model fenced as one whole block.
 * @param text - streamed rewrite.
 * @returns the body without an enclosing fence.
 */
function unwrapFence(text) {
  const trimmed = text.trim()
  const match = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1$/u.exec(trimmed)
  return match === null ? trimmed : match[2]
}

/**
 * Render a failed request as one user-facing explanation, naming the route
 * and saying what to do when the session's model is not usable.
 * @param route - provider and model the rewrite was sent to.
 * @param message - provider or adapter detail, when one was returned.
 * @returns the message shown in the control's tooltip.
 */
function polishFailure(route, message) {
  const detail = typeof message === 'string' ? message.trim() : ''
  const model = `${route.provider}/${route.model}`
  if (/no access to model|does not have access|model[^.]*?(?:not found|unavailable|not available|does not exist)/i.test(detail)) {
    return `The session's current model (${model}) is not available to this account. Pick another model in the composer, then press polish again. Details: ${detail}`
  }
  const suffix = detail === '' ? '' : ` Details: ${detail}`
  return `The polish request failed on ${model}. The draft was left unchanged.${suffix}`
}
