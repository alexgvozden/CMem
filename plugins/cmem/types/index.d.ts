/** What `/cmem-status` reports: the plugin loaded, and where the rule store lives. */
export type CMemStatus = {
  loaded: boolean
  storeDir: string
}
