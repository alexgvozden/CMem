/** What `/cmem-status` reports: the plugin loaded, and where the rule store lives. */
export type CMemStatus = {
  loaded: boolean
  storeDir: string
}

/** Whether a rule applies everywhere or in one project. */
export type RuleScope = 'user' | 'project'

/** An active rule is injected and enforced; a retired one is kept for history. */
export type RuleStatus = 'active' | 'retired'

/** Where a rule came from. */
export type RuleSource = 'prompt' | 'auto-memory' | 'manual'

/** When a rule applies: on the listed tools, a pattern, words, or always. */
export type RuleWhen = {
  tools?: string[]
  match?: string
  words?: string[]
  always?: boolean
}

/** What a rule has done so far. */
export type RuleStats = {
  injected: number
  denied: number
  lastFired: string | null
}

/** One remembered rule. */
export type Rule = {
  /** `r-<yyyymmdd>-<4 chars>`. */
  id: string
  scope: RuleScope
  /** The project key, on a project rule only. */
  project?: string
  text: string
  when?: RuleWhen
  hard: boolean
  instead?: string
  source: RuleSource
  /** The auto-memory file a rule came from, on an auto-memory rule only. */
  sourceRef?: string
  /** The note's hash when the user settled a clash for that note version; note-check treats a match as migrated. */
  noteHash?: string
  /** The id of the rule this one replaces, or null. */
  supersedes?: string | null
  status: RuleStatus
  created: string
  updated: string
  stats: RuleStats
}

/** The rule fields an offer carries before the user accepts it. */
export type OfferDraft = {
  scope?: RuleScope
  project?: string
  text: string
  when?: RuleWhen
  hard?: boolean
  instead?: string
}

/** What kind of change an offer is. */
export type OfferKind = 'new' | 'update' | 'clash'

/** A proposed new, updated or clashing rule, waiting for the user. */
export type Offer = {
  id: string
  kind: OfferKind
  draft: OfferDraft
  /** The rule an update or clash is about, or null. */
  updates: string | null
  /** The auto-memory path a note offer came from, or null. */
  note: string | null
  /** The first 200 characters of the prompt or note; local to this file. */
  excerpt: string
  model: string
  created: string
  /** The project key when the offer was captured, also for a user-scope draft. */
  project?: string
  /** Every auto-memory note a merged review offer stands for, `note` first (step 8.4). */
  sourceRefs?: string[]
  /** A rule heard live that goes against the user's CLAUDE.md; Save asks first (step 8.5). */
  contradicts?: true
  /**
   * Claude wrote the rule into a CLAUDE.md file or an auto-memory note in the
   * turn it was heard (step 8.13); the card offers Save in CMem too and Dismiss.
   */
  covered?: OfferCoveredBy
}

/** Where a heard rule was already written in its turn (step 8.13). */
export type OfferCoveredBy = 'claude-md' | 'memory'

/** A tighter trigger for a rule with a common word (step 8.24): what to show, and the words Use writes. */
export type BroadSuggestion = {
  /** The phrase, or the words joined with ", " when the broad word is only left out. */
  label: string
  /** The rule's whole new `when.words`. */
  words: string[]
}

/** A rule that listens for a common word (step 8.24), for the Rules tab's review. */
export type BroadRule = {
  id: string
  text: string
  /** All its trigger words, as saved. */
  words: string[]
  /** The ones that are broad and not kept, as saved. */
  broad: string[]
  /** Up to three; empty when none could be worked out. */
  suggestions: BroadSuggestion[]
}

/** The values the plugin keeps in the session's own state. */
declare module 'claude-code' {
  interface PluginState {
    cmem: {
      /** A scope the person flipped on an offer, by offer id, until it is saved. */
      scopeOverrides: Record<string, 'user' | 'project'>
      /** Make hard's dry match by offer id, until the offer is saved or dismissed. */
      hardPreviews: Record<string, { total: number; count: number; calls: string[] }>
      /** The pane's open tab; null until the person picks one, so the pane picks. */
      paneTab: 'offers' | 'rules' | 'activity' | null
      /** The Activity tab's This chat / All chats choice (step 8.17); 'this' until picked. */
      activityScope: 'this' | 'all'
      /** The offer card shown, as an index into the offers list. */
      offerIndex: number
      /** The rule the action row acts on, by id, or null for the first one shown. */
      selectedRule: string | null
      /** The Activity row whose details are shown, by its key, or null. */
      selectedActivity: string | null
      /** The Rules tab's filter text, as typed. */
      ruleFilter: string
      /** The offer whose "Why dismiss?" question is open, by id, or null. */
      dismissAsk: string | null
      /** The open edit field: an offer's text, a clash's rule, or a saved rule. */
      paneEdit: { kind: 'offer' | 'clash' | 'rule'; id: string } | null
      /** The open edit's typed or proposed text and Ask's state (step 8.15), for that edit only; in memory only. */
      editDraft: {
        kind: 'offer' | 'clash' | 'rule'
        id: string
        draft?: string
        /** What was typed into Ask Claude to change it. */
        ask?: string
        phase?: 'asking' | 'proposed' | 'failed'
        reason?: string
        version: number
      } | null
      /** The first-run card's counts: notes still to review and their projects, or null. */
      firstRunOffer: { notes: number; projects: number } | null
      /** The CMem-only confirmation's counts and backup folder, or null when closed. */
      cmemOnlyAsk: { notes: number; projects: number; folder: string } | null
      /** The CMem-only notice: a failure, or the restore line with its command, or null. */
      cmemOnlyNotice: { text: string; command?: string } | null
      /** Remove note's second question for a note not proven yet, or null when closed. */
      noteRemoveAsk: { ruleId: string; text: string } | null
      /** Why the last Remove note or Restore did nothing, with the note's new text when it changed. */
      noteNotice: { text: string; changed?: string } | null
      /** The offer whose "Save anyway" question is open (it goes against CLAUDE.md), by id, or null. */
      saveAsk: string | null
      /** A remark about the user's own tool (step 8.5): its text, shown until Dismiss, or null. */
      toolNotice: { text: string } | null
      /** The last prompt the classifier missed, for Try again; in memory only, never written. */
      missedPrompt: string | null
      /** The running button action's word for the top line (step 8.20), e.g. "Saving…"; in memory only. */
      paneBusy: string | null
      /** The Rules tab's common-words review (step 8.24): the rule shown by index, and the Edit words field's text while open; null when closed. */
      broadReview: { index: number; words?: string } | null
      /** The rule a note-clash choice left (step 8.14), shown with Edit until Done; in memory only. */
      clashResult: {
        choice: 'both' | 'note' | 'merge' | 'keep'
        ruleId: string
        project?: string
      } | null
    }
  }
}
