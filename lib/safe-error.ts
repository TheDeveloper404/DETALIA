// Mesaj de eroare sigur pentru loguri și telemetrie. `DrizzleQueryError.message` are forma
// "Failed query: <sql>\nparams: <valori>" — valorile (email, text de comentariu) nu au voie în loguri/PostHog.
export function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cut = message.indexOf("\nparams:");
  return cut === -1 ? message : message.slice(0, cut);
}
