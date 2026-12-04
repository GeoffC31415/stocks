// Distinct roles for the summary endpoint, kept explicitly separate so a
// catalog lookup is never mistaken for an account-scoped valuation:
//
// - catalog: the unscoped /summary payload, used ONLY to enumerate the
//   accounts available to filters. It is not an account-scoped figure.
// - account data: the same payload for a selected account (or the catalog
//   payload when the scope is "all"). Reuses the catalog cache so both
//   Topbar and AppShell share one request.
export const summaryCatalogKey = ["summary", "catalog"] as const;

export function summaryAccountKey(account?: string | null) {
  return account ? (["summary", "account", account] as const) : summaryCatalogKey;
}
