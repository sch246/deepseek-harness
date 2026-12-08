/** Provider-owned presentation destinations and UTF-16 display ranges. */
export interface TextLink {
  readonly start: number
  readonly end: number
  readonly target: string
  readonly label?: string
  readonly title?: string
}

/** Asynchronous display recognition with consumer-owned activation. */
export interface TextLinks {
  /**
   * Resolve disjoint ordered ranges; token modes require one complete-value range.
   * @param text - Parsed Markdown value.
   * @param mode - Parsed node context; filesystem discovery belongs only to inline-code.
   * @returns confirmed ranges without editing source text.
   */
  resolve(text: string, mode: 'text' | 'inline-code' | 'target'): Promise<readonly TextLink[]>
  /**
   * Activate a provider destination.
   * @param target - Opaque recognized destination.
   */
  open(target: string): void
}
