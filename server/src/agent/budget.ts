const DAY_MS = 86_400_000;

/** Total model tokens per UTC day. In memory: a restart resets it (shortcut: use a shared counter with several instances). */
export class TokenBudget {
  private used = 0;
  private day: number;

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {
    this.day = this.today();
  }

  private today = () => Math.floor(this.now() / DAY_MS);

  private roll(): void {
    if (this.day !== this.today()) {
      this.day = this.today();
      this.used = 0;
    }
  }

  add(tokens: number): void {
    this.roll();
    this.used += tokens;
  }

  exhausted(): boolean {
    this.roll();
    return this.used >= this.limit;
  }

  msUntilReset(): number {
    return (this.day + 1) * DAY_MS - this.now();
  }
}
