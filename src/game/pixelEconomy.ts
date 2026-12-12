// Pixeltown's own currency: settings only (approved plan, stage 1.2). NOT in use yet: no wallets exist, no coins are
// given to anyone. Kept apart from Snowstorm's crowns: nothing here reads or changes crowns, and nothing ever converts
// between them. When the currency is built it gets pixel.wallets (no negative balances) and pixel.coin_ledger
// (every change once, by reference), changed only on the server.
//
// Every value can be overridden without a code change with the env setting PIXEL_ECONOMY (JSON), e.g.
//   PIXEL_ECONOMY='{"startCoins":100,"tradeFeeBps":500}'

export interface PixelEconomy {
  currency: { fi: string; en: string };
  /** coins a new Pixeltown account gets, once per account */
  startCoins: number;
  /** market fee in basis points (500 = 5 %), taken from the seller's price */
  tradeFeeBps: number;
  /** a daily login reward: off at the start */
  dailyLogin: { on: boolean; coins: number };
  /** coins are earned from tasks and events (filled in later, one row per task/event) */
  rewards: Record<string, number>;
  /** never: no real-money purchase or cash-out of coins */
  realMoney: false;
}

export const PIXEL_ECONOMY_DEFAULTS: PixelEconomy = Object.freeze({
  currency: { fi: 'Kolikot', en: 'Coins' },
  startCoins: 100,
  tradeFeeBps: 500,
  dailyLogin: { on: false, coins: 0 },
  rewards: {},
  realMoney: false,
}) as PixelEconomy;

/** the settings in use: defaults plus PIXEL_ECONOMY; refuses values that would break the rules */
export function pixelEconomy(env = process.env.PIXEL_ECONOMY): PixelEconomy {
  const o = env ? JSON.parse(env) as Partial<PixelEconomy> : {};
  const e: PixelEconomy = { ...PIXEL_ECONOMY_DEFAULTS, ...o, currency: { ...PIXEL_ECONOMY_DEFAULTS.currency, ...(o.currency ?? {}) },
    dailyLogin: { ...PIXEL_ECONOMY_DEFAULTS.dailyLogin, ...(o.dailyLogin ?? {}) }, rewards: { ...(o.rewards ?? {}) }, realMoney: false };
  const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  if (!int(e.startCoins, 0, 1_000_000) || !int(e.tradeFeeBps, 0, 5000) || !int(e.dailyLogin.coins, 0, 1_000_000)
    || Object.values(e.rewards).some(v => !int(v, 0, 1_000_000))) throw new Error('bad PIXEL_ECONOMY');
  return e;
}
