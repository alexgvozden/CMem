/**
 * The plain pane that lists pending offers: Save, Change scope and Dismiss. An
 * update offers Replace and Keep both instead of Save. Make hard checks the
 * session's recent tool calls before a hard rule is saved. Phase 4 replaces the
 * pane, so it keeps no styling and no extra sections. It reads the store on
 * every draw; a press writes through the store and asks the surface to redraw.
 * The state a person flips or previews on an offer lives in this pane's own
 * atoms, because the store has no offer patch.
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface, RenderInput } from 'claude-code'

import { maskKeys } from './key'
import { hasToolCondition, matchTool } from './match'
import type { ToolCall } from './match'
import { RuleNotFoundError } from './store'
import type { AddRuleInput, Store } from './store'
import type { Offer, Rule, RuleScope } from '../types'

/** The pane's id, opened by `/cmem` and drawn by the `ui.render` hook. */
export const PANE_ID = 'cmem'
export const PANE_TITLE = 'CMem offers'

/** The store calls the pane makes. */
export type PaneStore = Pick<Store, 'listOffers' | 'addRule' | 'removeOffer'>

export type PaneDeps = {
  store: PaneStore
  /** The session's last tool calls, newest last, for Make hard's dry match. */
  recentCalls?: () => ToolCall[]
}

/** A scope the person flipped on an offer, kept here until it is saved. */
const scopes = atom({ plugin: 'cmem', key: 'scopeOverrides' } as const, {} as Record<string, RuleScope>)

/** A dry match shown under an offer after its Make hard press. */
type HardPreview = { total: number; count: number; calls: string[] }

/** The dry match by offer id, until the offer is saved or dismissed. */
const hardPreviews = atom({ plugin: 'cmem', key: 'hardPreviews' } as const, {} as Record<string, HardPreview>)

/** The rule source for an offer, which came from an entered prompt. */
const SOURCE: AddRuleInput['source'] = 'prompt'

function cut(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function scopeOf(offer: Offer, overrides: Record<string, RuleScope>): RuleScope {
  return overrides[offer.id] ?? offer.draft.scope ?? 'user'
}

/**
 * True when a draft could be made hard: not already hard, with tools or a
 * non-empty pattern. A draft without one would refuse every tool call.
 */
function canBeHard(offer: Offer): boolean {
  if (offer.draft.hard === true) return false
  return hasToolCondition(offer.draft.when)
}

/** The offer's draft as the active rule `matchTool` is run against. */
function draftRule(offer: Offer, scope: RuleScope, project?: string): Rule {
  const rule: Rule = {
    id: `draft-${offer.id}`,
    scope,
    text: offer.draft.text,
    hard: true,
    source: SOURCE,
    supersedes: null,
    status: 'active',
    created: '',
    updated: '',
    stats: { injected: 0, denied: 0, lastFired: null },
  }
  if (project !== undefined) rule.project = project
  if (offer.draft.when !== undefined) rule.when = offer.draft.when
  if (offer.draft.instead !== undefined) rule.instead = offer.draft.instead
  return rule
}

/** A recorded call as one line: the tool name and its command or path. */
function callLabel(call: ToolCall): string {
  const input = typeof call.input === 'string' ? call.input : undefined
  return input === undefined ? call.tool : `${call.tool}: ${input}`
}

async function dismiss($: EngineInterface, deps: PaneDeps, id: string): Promise<void> {
  await deps.store.removeOffer(id)
  await update($, scopes, map => {
    const next = { ...map }
    delete next[id]
    return next
  })
  await update($, hardPreviews, map => {
    const next = { ...map }
    delete next[id]
    return next
  })
  await $.ui.invalidate('ui.render')
}

type SaveOptions = {
  /** Save the rule as hard, whatever the draft says (Make hard's Save as hard). */
  hard?: boolean
  /** Add the new rule without retiring the one an update names (Keep both). */
  keep?: boolean
}

/**
 * Saves the offer under the scope flipped last (read afresh, not the one drawn)
 * and the project the offer was captured in, never the current session's. An
 * update retires its old rule where that rule lives, unless Keep both was
 * chosen; if the old rule is gone, nothing is saved and the offer stays.
 */
async function save($: EngineInterface, deps: PaneDeps, offer: Offer, options: SaveOptions = {}): Promise<void> {
  const scope = scopeOf(offer, (await read($, scopes)) ?? {})
  const captured = offer.project ?? offer.draft.project
  const project = scope === 'project' ? captured : undefined
  if (scope === 'project' && !project) {
    await $.ui.toast('No project key, so the rule was not saved.')
    return
  }

  const replace = offer.kind === 'update' && options.keep !== true
  try {
    await deps.store.addRule({
      scope,
      project,
      text: offer.draft.text,
      when: offer.draft.when,
      hard: options.hard ?? offer.draft.hard,
      instead: offer.draft.instead,
      source: SOURCE,
      supersedes: replace ? offer.updates : undefined,
      supersedesProject: captured,
    })
  } catch (error) {
    if (!(error instanceof RuleNotFoundError)) throw error
    await $.ui.toast('The rule this offer updates is gone, so the offer was not saved.')
    return
  }
  await dismiss($, deps, offer.id)
}

async function changeScope($: EngineInterface, id: string, to: RuleScope): Promise<void> {
  await update($, scopes, map => ({ ...map, [id]: to }))
  await $.ui.invalidate('ui.render')
}

/**
 * The dry match: runs the draft as an active rule against the session's last
 * tool calls in its scope and project, and keeps the count and up to three
 * matching calls for the pane. Nothing is saved.
 */
async function previewHard($: EngineInterface, deps: PaneDeps, offer: Offer): Promise<void> {
  const scope = scopeOf(offer, (await read($, scopes)) ?? {})
  const captured = offer.project ?? offer.draft.project
  const project = scope === 'project' ? captured : undefined
  const calls = deps.recentCalls?.() ?? []
  const rule = draftRule(offer, scope, project)
  const matched = calls.filter(call => matchTool([rule], call, project).length > 0)
  const preview: HardPreview = {
    total: calls.length,
    count: matched.length,
    calls: matched.slice(0, 3).map(call => cut(callLabel(call))),
  }
  await update($, hardPreviews, map => ({ ...map, [offer.id]: preview }))
  await $.ui.invalidate('ui.render')
}

/** Runs a button's action; a failure shows a toast instead of escaping. */
async function guarded($: EngineInterface, action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch {
    try {
      await $.ui.toast('CMem could not do that; please try again.')
    } catch {
      // Nothing more to tell; never throw out of a button.
    }
  }
}

/**
 * Draws the pane from the store, for the `ui.render` hook `register.tsx` sets
 * on `{ component: 'Pane', requestId: PANE_ID }`.
 */
export async function renderPane($: EngineInterface, e: RenderInput<'Pane'>, deps: PaneDeps) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const offers = await deps.store.listOffers()
  const overrides = (await read($, scopes)) ?? {}
  const previews = (await read($, hardPreviews)) ?? {}

  return (
    <Box flexDirection="column">
      {offers.length === 0 && <Text dimColor>There are no pending offers.</Text>}
      {offers.map(offer => {
        const scope = scopeOf(offer, overrides)
        const other: RuleScope = scope === 'user' ? 'project' : 'user'
        const update = offer.kind === 'update'
        const preview = previews[offer.id]

        return (
          <Box key={offer.id} flexDirection="column">
            <Text>
              {offer.kind} · {scope} · {maskKeys(offer.draft.text)}
            </Text>
            <Text dimColor>{cut(maskKeys(offer.excerpt))}</Text>
            <Box flexDirection="row">
              <Button key={`save-${offer.id}`} onPress={() => guarded($, () => save($, deps, offer))}>
                {update ? 'Replace' : 'Save'}
              </Button>
              {update && (
                <Button key={`keep-${offer.id}`} onPress={() => guarded($, () => save($, deps, offer, { keep: true }))}>
                  Keep both
                </Button>
              )}
              <Button key={`scope-${offer.id}`} onPress={() => guarded($, () => changeScope($, offer.id, other))}>
                Change scope
              </Button>
              <Button key={`dismiss-${offer.id}`} onPress={() => guarded($, () => dismiss($, deps, offer.id))}>
                Dismiss
              </Button>
            </Box>
            {canBeHard(offer) && preview === undefined && (
              <Button key={`hard-${offer.id}`} onPress={() => guarded($, () => previewHard($, deps, offer))}>
                Make hard
              </Button>
            )}
            {canBeHard(offer) && preview !== undefined && (
              <Box flexDirection="column">
                {preview.total === 0 ? (
                  <Text dimColor>No tool calls yet in this session.</Text>
                ) : (
                  <Text dimColor>
                    This rule would refuse {preview.count} of the last {preview.total} tool calls.
                  </Text>
                )}
                {preview.calls.map((line, index) => (
                  <Text key={`hard-call-${offer.id}-${index}`} dimColor>
                    {line}
                  </Text>
                ))}
                <Button
                  key={`hard-save-${offer.id}`}
                  onPress={() => guarded($, () => save($, deps, offer, { hard: true }))}
                >
                  Save as hard
                </Button>
              </Box>
            )}
          </Box>
        )
      })}
    </Box>
  )
}
