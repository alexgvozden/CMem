/**
 * The plain pane that lists pending offers: Save, Change scope and Dismiss.
 * Phase 4 replaces it, so it keeps no styling and no extra sections. It reads
 * the store on every draw; a press writes through the store and asks the
 * surface to redraw. The scope a person flips on an offer before saving lives
 * in this pane's own state, because the store has no offer patch.
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface, RenderInput } from 'claude-code'

import type { AddRuleInput, Store } from './store'
import type { Offer, RuleScope } from '../types'

/** The pane's id, opened by `/cmem` and drawn by the `ui.render` hook. */
export const PANE_ID = 'cmem'
export const PANE_TITLE = 'CMem offers'

/** The store calls the pane makes. */
export type PaneStore = Pick<Store, 'listOffers' | 'addRule' | 'removeOffer'>

export type PaneDeps = {
  store: PaneStore
  /** The project key, when the working folder named one. */
  project?: string
}

/** A scope the person flipped on an offer, kept here until it is saved. */
const scopes = atom({ plugin: 'cmem', key: 'scopeOverrides' } as const, {} as Record<string, RuleScope>)

/** The rule source for an offer, which came from an entered prompt. */
const SOURCE: AddRuleInput['source'] = 'prompt'

function cut(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function scopeOf(offer: Offer, overrides: Record<string, RuleScope>): RuleScope {
  return overrides[offer.id] ?? offer.draft.scope ?? 'user'
}

async function dismiss($: EngineInterface, deps: PaneDeps, id: string): Promise<void> {
  await deps.store.removeOffer(id)
  await update($, scopes, map => {
    const next = { ...map }
    delete next[id]
    return next
  })
  await $.ui.invalidate('ui.render')
}

async function save($: EngineInterface, deps: PaneDeps, offer: Offer, scope: RuleScope): Promise<void> {
  const project = scope === 'project' ? (offer.draft.project ?? deps.project) : undefined
  if (scope === 'project' && !project) {
    await $.ui.toast('No project key, so the rule was not saved.')
    return
  }

  await deps.store.addRule({
    scope,
    project,
    text: offer.draft.text,
    when: offer.draft.when,
    hard: offer.draft.hard,
    instead: offer.draft.instead,
    source: SOURCE,
    supersedes: offer.kind === 'update' ? offer.updates : undefined,
  })
  await dismiss($, deps, offer.id)
}

/**
 * Draws the pane from the store, for the `ui.render` hook `register.tsx` sets
 * on `{ component: 'Pane', requestId: PANE_ID }`.
 */
export async function renderPane($: EngineInterface, e: RenderInput<'Pane'>, deps: PaneDeps) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const offers = await deps.store.listOffers()
  const overrides = (await read($, scopes)) ?? {}

  return (
    <Box flexDirection="column">
      {offers.length === 0 && <Text dimColor>There are no pending offers.</Text>}
      {offers.map(offer => {
        const scope = scopeOf(offer, overrides)
        const other: RuleScope = scope === 'user' ? 'project' : 'user'

        return (
          <Box key={offer.id} flexDirection="column">
            <Text>
              {offer.kind} · {scope} · {offer.draft.text}
            </Text>
            <Text dimColor>{cut(offer.excerpt)}</Text>
            <Box flexDirection="row">
              <Button key={`save-${offer.id}`} onPress={() => save($, deps, offer, scope)}>
                Save
              </Button>
              <Button
                key={`scope-${offer.id}`}
                onPress={() => update($, scopes, map => ({ ...map, [offer.id]: other }))}
              >
                Change scope
              </Button>
              <Button key={`dismiss-${offer.id}`} onPress={() => dismiss($, deps, offer.id)}>
                Dismiss
              </Button>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}
