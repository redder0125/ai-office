/** Identify provider quota failures returned as ordinary ACP assistant text. */
export function isAcpQuotaFailure(text: string): boolean {
  return /(?:individual\s+)?quota\s+(?:has\s+been\s+)?(?:reached|exhausted)|rate\s+limit\s+(?:reached|exceeded)|usage\s+limit\s+(?:reached|exceeded)|할당량.{0,12}(?:초과|소진)|사용량.{0,12}(?:초과|한도)/i.test(text)
}
